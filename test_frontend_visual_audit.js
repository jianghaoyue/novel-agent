#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const BASE_URL = process.env.NOVEL_AGENT_BASE || 'http://127.0.0.1:4567';

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function countMatches(text, pattern) {
  return (text.match(pattern) || []).length;
}

function hasAll(text, values) {
  return values.filter(value => !text.includes(value));
}

function parseHexColor(value) {
  const raw = String(value || '').trim();
  const match = raw.match(/^#([0-9a-fA-F]{6})$/);
  if (!match) return null;
  const hex = match[1];
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

function channelLuminance(value) {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color) {
  return 0.2126 * channelLuminance(color.r)
    + 0.7152 * channelLuminance(color.g)
    + 0.0722 * channelLuminance(color.b);
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function cssVariables(css) {
  const vars = {};
  for (const match of css.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

async function fetchText(route) {
  const res = await fetch(BASE_URL + route);
  const text = await res.text();
  assert.equal(res.ok, true, `${route} should return 2xx`);
  return { status: res.status, text };
}

async function fetchJSON(route) {
  const { text } = await fetchText(route);
  return JSON.parse(text);
}

async function main() {
  const html = read('public/index.html');
  const css = read('public/style.css');
  const app = read('public/app.js');
  const server = read('server.js');

  new vm.Script(app, { filename: 'public/app.js' });
  new vm.Script(server, { filename: 'server.js' });

  const requiredIds = [
    'panel-sessions',
    'panel-chat',
    'panel-editor',
    'panel-files',
    'btn-open-settings',
    'character-panel',
    'character-list',
    'character-detail',
    'material-title',
    'material-list',
    'material-save',
    'graph-canvas',
    'chat-input',
  ];
  const missingIds = requiredIds.filter(id => !html.includes(`id="${id}"`));
  assert.deepEqual(missingIds, [], 'critical DOM ids should remain present');

  const requiredCssMarkers = [
    'NovelAgent visual layer: Ink Manuscript cockpit',
    'NovelAgent visual layer: authored empty states and work surfaces',
    '#app .mode-brand',
    '#preview-content.md-preview',
    '#app .character-card::after',
    '#app .btn-sm',
    '#app .chat-welcome::before',
    '#app .editor-placeholder::before',
    'NovelAgent visual layer: quiet motion and responsive density',
    'NovelAgent visual layer: long-form readability',
    'prefers-reduced-motion',
  ];
  const missingCssMarkers = hasAll(css, requiredCssMarkers);
  assert.deepEqual(missingCssMarkers, [], 'visual layer markers should exist');

  assert.equal(countMatches(css, /{/g), countMatches(css, /}/g), 'CSS braces should be balanced');
  assert.equal(/letter-spacing:\s*-/.test(css), false, 'negative letter-spacing is disallowed');
  assert.equal(/font-size:\s*[^;]*(vw|vh|vmin|vmax)/.test(css), false, 'viewport-scaled font sizes are disallowed');
  assert.equal(/rgba\(188,140,255|#bc8cff|purple|violet/i.test(css), false, 'purple dominance should be avoided');
  assert.ok(css.includes('@media (max-width: 980px)'), 'desktop-to-tablet responsive rule should exist');
  assert.ok(css.includes('@media (max-width: 720px)'), 'mobile responsive rule should exist');
  assert.ok(css.includes('#app .editor-actions .btn-sm'), 'editor icon buttons should keep stable dimensions');
  assert.ok(css.includes('#app .btn-sm'), 'shared text buttons should keep stable dimensions');
  assert.ok(css.includes('min-height: 28px'), 'small text buttons should keep a stable hit target');
  assert.ok(css.includes('#app .chat-messages'), 'chat message density should be explicitly controlled');
  assert.ok(css.includes('line-height: 1.62'), 'long-form input fields should keep readable line height');
  assert.ok(css.includes('max-width: 72ch'), 'long-form preview text should keep readable line length');
  assert.ok(css.includes('#app .material-card::after'), 'material cards should expose the visual clue rail');
  assert.ok(css.includes('#app .character-card::after'), 'character cards should expose the visual clue rail');
  assert.ok(countMatches(css, /@keyframes\s+/g) >= 2, 'meaningful motion primitives should exist');

  const warmCount = countMatches(css, /239,230,209|199,160,74|c7a04a|efe6d1/gi);
  const tealCount = countMatches(css, /102,182,168|66b6a8|114,185,139|72b98b/gi);
  const redCount = countMatches(css, /213,138,134|224,106,95|e06a5f|f85149/gi);
  assert.ok(warmCount >= 12, 'warm manuscript palette should be represented');
  assert.ok(tealCount >= 10, 'teal system/status palette should be represented');
  assert.ok(redCount >= 4, 'danger/accent palette should be represented');

  const vars = cssVariables(css);
  for (const name of ['bg-base', 'bg', 'bg-2', 'text', 'text-2', 'accent', 'teal', 'red']) {
    assert.ok(vars[name], `CSS variable --${name} should exist`);
  }
  const bg = parseHexColor(vars.bg);
  const bgBase = parseHexColor(vars['bg-base']);
  const text = parseHexColor(vars.text);
  const text2 = parseHexColor(vars['text-2']);
  const accent = parseHexColor(vars.accent);
  const teal = parseHexColor(vars.teal);
  assert.ok(bg && bgBase && text && text2 && accent && teal, 'core palette colors should be hex values');
  assert.ok(contrastRatio(text, bg) >= 7, '--text should be highly readable on --bg');
  assert.ok(contrastRatio(text2, bg) >= 4.5, '--text-2 should be readable on --bg');
  assert.ok(contrastRatio(accent, bgBase) >= 4.5, '--accent should be readable on --bg-base');
  assert.ok(contrastRatio(teal, bgBase) >= 4.5, '--teal should be readable on --bg-base');

  const servedHtml = await fetchText('/');
  const servedCss = await fetchText('/style.css');
  const servedApp = await fetchText('/app.js');
  assert.ok(servedHtml.text.includes('mode-brand'), 'served HTML should include brand anchor');
  assert.ok(servedCss.text.includes('authored empty states'), 'served CSS should include current visual layer');
  assert.ok(servedApp.text.includes('setUpdateDraftSelection'), 'served JS should include draft selection behavior');

  const categories = await fetchJSON('/api/material-categories');
  assert.equal(categories.ok, true, 'material categories endpoint should be ok');
  assert.equal(categories.categories.length, 7, 'material categories count should remain 7');

  const novelPath = 'D:/novel/novel-agent/docs/井底月光';
  const characters = await fetchJSON('/api/characters?' + new URLSearchParams({ novelPath }).toString());
  assert.equal(characters.ok, true, 'characters endpoint should be ok');
  assert.equal(Array.isArray(characters.items), true, 'characters endpoint should return an items array');

  console.log(JSON.stringify({
    ok: true,
    baseUrl: BASE_URL,
    domIds: requiredIds.length,
    cssBytes: css.length,
    palette: { warmCount, tealCount, redCount },
    contrast: {
      textOnBg: Number(contrastRatio(text, bg).toFixed(2)),
      text2OnBg: Number(contrastRatio(text2, bg).toFixed(2)),
      accentOnBgBase: Number(contrastRatio(accent, bgBase).toFixed(2)),
      tealOnBgBase: Number(contrastRatio(teal, bgBase).toFixed(2)),
    },
    resources: {
      html: servedHtml.status,
      css: servedCss.status,
      app: servedApp.status,
    },
    materialCategories: categories.categories.length,
    characterCount: characters.items.length,
  }, null, 2));
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
