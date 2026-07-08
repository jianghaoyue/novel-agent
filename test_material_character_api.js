#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const ROOT = __dirname;
const BASE_URL = process.env.NOVEL_AGENT_BASE || 'http://127.0.0.1:4567';
const TMP_ROOT = path.join(ROOT, 'tmp');
const NOVEL_PATH = process.env.NOVEL_SMOKE_PATH
  ? path.resolve(process.env.NOVEL_SMOKE_PATH)
  : path.join(TMP_ROOT, 'api-smoke-novel');

const MATERIAL_ID = 'mat_codex_api_smoke';
const MATERIAL_TITLE = '验收素材-Codex-Smoke';
const CHARACTER_NAME = '验收人物-Codex-Smoke';
const CHARACTER_RENAMED = '验收人物-Codex-Smoke-改';

const cleanupBindingIds = new Set();

function assertInsideTmp(target) {
  const resolved = path.resolve(target);
  const tmpRoot = path.resolve(TMP_ROOT);
  const relative = path.relative(tmpRoot, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !relative) {
    throw new Error(`拒绝清理非 tmp 临时目录: ${resolved}`);
  }
}

function query(params = {}) {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') q.set(key, String(value));
  }
  return q.toString();
}

async function api(method, route, body, options = {}) {
  const url = new URL(route, BASE_URL);
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let data = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new Error(`${method} ${url.pathname} 返回非 JSON: ${text.slice(0, 160)}`);
    }
  }
  if (!res.ok) throw new Error(`${method} ${url.pathname} HTTP ${res.status}: ${text.slice(0, 160)}`);
  if (!options.allowAppError && data && data.ok === false) {
    throw new Error(`${method} ${url.pathname} 失败: ${data.error || 'unknown error'}`);
  }
  return data;
}

async function removeTempNovel() {
  assertInsideTmp(NOVEL_PATH);
  await fs.rm(NOVEL_PATH, { recursive: true, force: true });
}

async function archiveSmokeMaterial() {
  try {
    await api('DELETE', `/api/materials?${query({ id: MATERIAL_ID })}`, undefined, { allowAppError: true });
  } catch (err) {
    return `素材归档清理跳过: ${err.message}`;
  }
  return '';
}

async function cleanupBindings() {
  const warnings = [];
  for (const id of cleanupBindingIds) {
    try {
      await api('DELETE', `/api/material-bindings?${query({ id, novelPath: NOVEL_PATH })}`, undefined, { allowAppError: true });
    } catch (err) {
      warnings.push(`绑定清理跳过 ${id}: ${err.message}`);
    }
  }
  return warnings;
}

async function smokeCharacters() {
  await removeTempNovel();

  const empty = await api('GET', `/api/characters?${query({ novelPath: NOVEL_PATH })}`);
  assert.equal(empty.ok, true);
  assert.equal(Array.isArray(empty.items), true);

  const created = await api('POST', '/api/characters', {
    novelPath: NOVEL_PATH,
    name: CHARACTER_NAME,
    aliases: ['SmokeAlias'],
    basic: {
      identity: '接口验收临时人物',
      appearance: '只用于自动化验收',
    },
    soul: {
      core_desire: '确认人物档案接口稳定',
      speech_pattern: '短句、直接',
    },
    state: {
      current_location: '临时验收场景',
      known_information: ['自己是临时测试人物'],
    },
    updated_by: 'api_smoke',
  });
  assert.equal(created.ok, true);
  assert.equal(created.character.name, CHARACTER_NAME);
  assert.equal(created.character.basic.identity, '接口验收临时人物');

  const loaded = await api('GET', `/api/characters/${encodeURIComponent(created.character.id)}?${query({ novelPath: NOVEL_PATH })}`);
  assert.equal(loaded.character.name, CHARACTER_NAME);

  const editedRecord = {
    ...loaded.character,
    name: CHARACTER_RENAMED,
    state: {
      ...loaded.character.state,
      current_location: '临时验收场景-已编辑',
      emotional_state: '稳定',
    },
    material_preferences: {
      ...(loaded.character.material_preferences || {}),
      dialogue_patterns: [MATERIAL_ID],
    },
  };

  const draft = await api('POST', '/api/characters/extract-updates', {
    novelPath: NOVEL_PATH,
    before: loaded.character,
    after: editedRecord,
    chapter: 1,
  });
  assert.equal(draft.ok, true);
  assert.equal(draft.draft.character, CHARACTER_RENAMED);
  assert.equal(draft.draft.chapter, 1);
  assert.equal(draft.changes.length > 0, true);
  assert.ok(draft.changes.some(item => item.path === 'state.current_location'));

  const applied = await api('POST', '/api/characters/apply-updates', {
    novelPath: NOVEL_PATH,
    draft: draft.draft,
    updated_by: 'api_smoke',
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.character.name, CHARACTER_RENAMED);
  assert.equal(applied.character.state.current_location, '临时验收场景-已编辑');

  const updated = await api('PUT', `/api/characters/${encodeURIComponent(applied.character.id)}`, {
    novelPath: NOVEL_PATH,
    record: {
      ...applied.character,
      state: {
        ...applied.character.state,
        emotional_state: '稳定-二次保存',
      },
    },
    updated_by: 'api_smoke',
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.character.name, CHARACTER_RENAMED);
  assert.equal(updated.character.state.current_location, '临时验收场景-已编辑');
  assert.equal(updated.character.state.emotional_state, '稳定-二次保存');

  const reindexed = await api('POST', '/api/characters/reindex', { novelPath: NOVEL_PATH });
  assert.equal(reindexed.ok, true);
  assert.ok(reindexed.items.some(item => item.name === CHARACTER_RENAMED));

  const deleted = await api('DELETE', `/api/characters/${encodeURIComponent(updated.character.id)}?${query({ novelPath: NOVEL_PATH })}`);
  assert.equal(deleted.ok, true);

  const finalList = await api('GET', `/api/characters?${query({ novelPath: NOVEL_PATH })}`);
  assert.equal(finalList.ok, true);
  assert.equal(finalList.items.some(item => item.name === CHARACTER_RENAMED || item.name === CHARACTER_NAME), false);
}

async function smokeMaterials() {
  const categories = await api('GET', '/api/material-categories');
  assert.equal(categories.ok, true);
  assert.equal(categories.categories.length >= 7, true);

  const saved = await api('POST', '/api/materials', {
    id: MATERIAL_ID,
    category: 'dialogue',
    title: MATERIAL_TITLE,
    content: '短句推进冲突，停顿后给出反击。',
    reusable_pattern: '先收住情绪，再用一句短促台词压回去。',
    applicable_scenes: ['对峙', '揭穿'],
    tags: ['api-smoke'],
    risk_notes: '自动化验收素材，最终会归档。',
    novelPath: NOVEL_PATH,
    created_by: 'api_smoke',
    archived: false,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.item.id, MATERIAL_ID);
  assert.equal(saved.item.archived_at, '');

  const active = await api('GET', `/api/materials?${query({ category: 'dialogue', q: 'Codex-Smoke' })}`);
  assert.ok(active.items.some(item => item.id === MATERIAL_ID && !item.archived_at));

  const binding = await api('POST', '/api/material-bindings', {
    novelPath: NOVEL_PATH,
    materialId: MATERIAL_ID,
    replaceMaterialBindings: true,
    bindings: [{
      target: { type: 'character', id: CHARACTER_RENAMED, label: CHARACTER_RENAMED },
      usage: 'reference',
      note: 'api smoke binding',
    }],
  });
  assert.equal(binding.ok, true);
  assert.equal(binding.count, 1);
  assert.equal(binding.items.length, 1);
  cleanupBindingIds.add(binding.items[0].id);

  const related = await api('GET', `/api/material-bindings/related?${query({ novelPath: NOVEL_PATH, characterId: CHARACTER_RENAMED })}`);
  assert.equal(related.ok, true);
  assert.ok(related.items.some(item => item.id === MATERIAL_ID));

  const archived = await api('DELETE', `/api/materials?${query({ id: MATERIAL_ID })}`);
  assert.equal(archived.ok, true);
  assert.equal(Boolean(archived.item.archived_at), true);

  const activeAfterArchive = await api('GET', `/api/materials?${query({ category: 'dialogue', q: 'Codex-Smoke' })}`);
  assert.equal(activeAfterArchive.items.some(item => item.id === MATERIAL_ID), false);

  const archivedList = await api('GET', `/api/materials?${query({ category: 'dialogue', q: 'Codex-Smoke', archived: 1 })}`);
  assert.ok(archivedList.items.some(item => item.id === MATERIAL_ID && item.archived_at));

  const restored = await api('POST', '/api/materials/restore', { id: MATERIAL_ID });
  assert.equal(restored.ok, true);
  assert.equal(restored.item.archived_at, '');

  const activeAfterRestore = await api('GET', `/api/materials?${query({ category: 'dialogue', q: 'Codex-Smoke' })}`);
  assert.ok(activeAfterRestore.items.some(item => item.id === MATERIAL_ID && !item.archived_at));

  const finalArchive = await api('DELETE', `/api/materials?${query({ id: MATERIAL_ID })}`);
  assert.equal(finalArchive.ok, true);
}

async function main() {
  const warnings = [];
  try {
    await smokeCharacters();
    await smokeMaterials();
  } finally {
    warnings.push(...await cleanupBindings());
    const archiveWarning = await archiveSmokeMaterial();
    if (archiveWarning) warnings.push(archiveWarning);
    await removeTempNovel();
  }

  console.log(JSON.stringify({
    ok: true,
    baseUrl: BASE_URL,
    novelPath: NOVEL_PATH,
    checks: [
      'characters:create/read/extract-update/apply-update/update/reindex/delete',
      'materials:save/list/bind/archive/restore/final-archive',
    ],
    warnings,
  }, null, 2));
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
