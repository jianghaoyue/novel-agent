#!/usr/bin/env node
'use strict';

const fs = require('fs/promises');
const path = require('path');

const TOOL_DIR = path.resolve(__dirname, '..');
const PROFILES_PATH = path.join(TOOL_DIR, 'profiles.json');

function parseArgs(argv) {
  const out = { query: '', genre: '', context: '', maxResults: 5 };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--query') out.query = argv[++i] || '';
    else if (arg === '--genre') out.genre = argv[++i] || '';
    else if (arg === '--context') out.context = argv[++i] || '';
    else if (arg === '--max-results') out.maxResults = Number(argv[++i]) || 5;
  }
  return out;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function uniq(values) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const text = String(value || '').trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function detectGenre(text, profiles) {
  const src = String(text || '').toLowerCase();
  const rules = [
    ['无限流', ['无限流', '副本', '规则怪谈', '惊悚游戏', '生存游戏']],
    ['悬疑', ['悬疑', '推理', '探案', '谜案', '真相', '凶手']],
    ['修仙', ['修仙', '仙侠', '宗门', '灵根', '筑基', '金丹', '秘境']],
    ['都市异能', ['都市异能', '异能', '超能', '都市', '觉醒能力']],
    ['女频情感', ['女频', '情感', '言情', '追妻', '重逢', '婚恋']],
    ['系统流', ['系统', '任务奖励', '面板', '签到', '外挂']]
  ];
  for (const [genre, keys] of rules) {
    if (keys.some(k => src.includes(k.toLowerCase()))) return genre;
  }
  return profiles[src] ? text : '泛类型网文';
}

async function searchDuckDuckGo(query, maxResults) {
  const url = 'https://duckduckgo.com/html/?q=' + encodeURIComponent(query);
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 Novel-Agent reader-market-search',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6'
    },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error('DuckDuckGo HTTP ' + res.status);
  const html = await res.text();
  const blocks = html.split(/<a rel="nofollow" class="result__a"/i).slice(1, maxResults + 1);
  return blocks.map((block) => {
    const href = (block.match(/href="([^"]+)"/i) || [])[1] || '';
    const titleHtml = (block.match(/>([\s\S]*?)<\/a>/i) || [])[1] || '';
    const snippetHtml = (block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>|class="result__snippet"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '';
    return {
      source: 'duckduckgo',
      title: stripHtml(titleHtml),
      url: href,
      snippet: stripHtml(snippetHtml)
    };
  }).filter(item => item.title || item.snippet);
}

async function searchOpenLibrary(query, maxResults) {
  const url = 'https://openlibrary.org/search.json?q=' + encodeURIComponent(query) + '&limit=' + maxResults;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('OpenLibrary HTTP ' + res.status);
  const data = await res.json();
  return (data.docs || []).slice(0, maxResults).map((doc) => ({
    source: 'openlibrary',
    title: doc.title || '',
    url: doc.key ? 'https://openlibrary.org' + doc.key : '',
    snippet: uniq([doc.author_name && doc.author_name.join(', '), doc.first_publish_year, doc.subject && doc.subject.slice(0, 6).join(', ')]).join(' · ')
  }));
}

function inferFromSources(sources) {
  const text = sources.map(s => [s.title, s.snippet].join(' ')).join(' ');
  const selling = [];
  const hooks = [];
  const risks = [];
  const patterns = [
    ['规则', '规则、限制、禁忌能形成持续期待'],
    ['副本', '副本目标和结算反馈是核心留存点'],
    ['反转', '反转需要提前铺线索，避免纯意外'],
    ['升级', '成长反馈要可感，不能只报境界名'],
    ['系统', '任务、奖励、惩罚要推动主角选择'],
    ['悬疑', '未知、线索、真相回收必须闭环'],
    ['恋爱', '关系推进要有选择、代价和回报'],
    ['复仇', '压迫、证据、反击节奏要明确']
  ];
  for (const [kw, note] of patterns) {
    if (text.includes(kw)) {
      selling.push(note);
      hooks.push(kw + '钩');
    }
  }
  if (!sources.length) risks.push('没有实时搜索结果，使用离线类型画像');
  return { selling, hooks, risks };
}

function buildDirectorNote(result) {
  return [
    '类型定位：' + result.genre,
    '目标读者：' + result.reader_profile.join('、'),
    '核心看点：' + result.selling_points.join('、'),
    '可用钩子：' + result.hooks.join('、'),
    '读者雷点：' + result.risks.join('、'),
    '给总控：围绕上述读者期待分配 Inspiration/Explorer/Writer/Polisher，不要让市场看点覆盖当前小说事实。'
  ].join('\n');
}

async function main() {
  const args = parseArgs(process.argv);
  const profiles = JSON.parse(await fs.readFile(PROFILES_PATH, 'utf8'));
  const combined = [args.genre, args.query, args.context].filter(Boolean).join(' ');
  const genre = args.genre || detectGenre(combined, profiles);
  const profile = profiles[genre] || {};
  const searchQuery = [args.query || args.context || genre, genre, '小说 读者 看点 书评 类型'].filter(Boolean).join(' ');
  const errors = [];
  let sources = [];

  for (const fn of [searchDuckDuckGo, searchOpenLibrary]) {
    try {
      const got = await fn(searchQuery, args.maxResults);
      sources.push(...got);
    } catch (e) {
      errors.push(e.message);
    }
  }
  sources = sources.slice(0, args.maxResults * 2);
  const inferred = inferFromSources(sources);
  const result = {
    ok: true,
    tool: 'reader-market-search',
    query: args.query,
    genre,
    used_network: sources.length > 0,
    source_count: sources.length,
    sources,
    reader_profile: uniq([...(profile.reader_profile || []), ...inferred.selling]).slice(0, 8),
    selling_points: uniq([...(profile.selling_points || []), ...inferred.selling]).slice(0, 8),
    hooks: uniq([...(profile.hooks || []), ...inferred.hooks]).slice(0, 8),
    risks: uniq([...(profile.risks || []), ...inferred.risks, ...errors.map(e => '搜索源异常: ' + e)]).slice(0, 8),
  };
  result.director_note = buildDirectorNote(result);
  process.stdout.write(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exitCode = 1;
});
