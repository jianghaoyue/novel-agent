/**
 * ═════════════════════════════════════════════════
 * NovelAgent UI — OpenWrite 风格前端主逻辑
 * 四栏布局：会话列表 | AI对话 | 文件编辑 | 文件目录
 * 保留 Fanbox 的 fs:changed 文件跟踪能力
 * ═════════════════════════════════════════════════
 */
(function () {
  'use strict';

  // ────────────────────────────────
  // 0. 全局状态
  // ────────────────────────────────
  const state = {
    sessions: [],          // [{id, title, messages[], createdAt, updatedAt}]
    activeSessionId: null,
    modelConfig: {
      mode: 'unified',     // 'unified' | 'per-agent'
      unified: { url: '', model: '', key: '', provider: 'openai' },
      agents: {
        director: { url: '', model: '', key: '', provider: 'openai', temperature: 0.7 },
        inspiration: { url: '', model: '', key: '', provider: 'openai', temperature: 0.7 },
        explorer: { url: '', model: '', key: '', provider: 'openai', temperature: 0.7 },
        writer: { url: '', model: '', key: '', provider: 'openai', temperature: 0.7 },
        polisher: { url: '', model: '', key: '', provider: 'openai', temperature: 0.7 },
      },
    },
    embeddingConfig: {
      provider: 'local',
      url: '',
      model: '',
      modelPreset: 'bge-m3',
      key: '',
      localProject: 'auto',
      topK: 8,
      scopes: { settings: true, chapters: true, characters: true, materials: false },
    },
    isModelReady: false,
    currentFile: null,     // {path, name, content, modified}
    editorView: 'overview', // overview | outline | plot | chapters
    cwd: '',               // 当前浏览的目录路径
    treeData: [],          // 目录树数据
    pendingImages: [],     // 兼容旧会话的图片预览缓存
    isGenerating: false,   // 正在生成中
    threadId: null,        // LangGraph 线程 ID
    systemPrompt: '',      // 当前系统提示词（写作助手角色）
    activeTool: null,      // 当前激活的工具栏预设 (memo|name|distill|breakdown|custom)
    abortController: null, // SSE 请求的中断控制器
    novelProjects: [],     // 已导入的小说项目列表
    currentNovel: null,    // 当前打开的小说项目路径
    characters: [],        // 当前小说人物索引
    activeCharacterId: null,
    materialPreview: null, // 发送前素材命中预览状态
  };

  // 工具栏预设系统提示词模板
  const TOOL_PROMPTS = {
    memo: {
      label: '备忘',
      icon: '📝',
      prompt: `你是一位专业的小说写作助手。你的任务是帮助作者记录和管理创作备忘。

请帮用户：
- 整理角色设定、世界规则、情节线索
- 将杂乱的信息结构化为清晰的备忘条目
- 发现设定矛盾或逻辑漏洞时主动提醒
- 用简洁的条目格式输出，便于后续查阅

输出格式：使用 Markdown，分类清晰，重点加粗。`,
    },
    name: {
      label: '起名',
      icon: '✨',
      prompt: `你是一位精通中文文学的起名专家。你的任务是为小说中的角色、地点、功法、势力等起名。

起名原则：
- 符合小说世界观和时代背景
- 名字要有寓意，避免俗套
- 提供3-5个候选方案，每个附带寓意解释
- 角色名要符合性格特征

输出格式：
**方案一：[名字]**
寓意：[解释]
适用场景：[说明]`,
    },
    distill: {
      label: '蒸馏',
      icon: '⚗️',
      prompt: `你是一位文学素材蒸馏专家。你的任务是从用户提供的文本中提炼写作精华。

蒸馏维度：
- 人物刻画手法（外貌、心理、行为描写技巧）
- 场景营造（环境渲染、氛围营造、感官调动）
- 叙事节奏（详略取舍、悬念设置、情绪推进）
- 语言风格（句式特点、修辞手法、用词偏好）
- 情感表达（含蓄与直露的平衡、情感锚点）

输出格式：分维度提炼，每条附原文佐证。`,
    },
    break: {
      label: '拆解',
      icon: '🔍',
      prompt: `你是一位资深的故事结构分析师。你的任务是帮用户拆解和规划情节结构。

拆解方法：
- 将情节拆分为「钩子→发展→转折→高潮→余波」五段式
- 标注每段的核心冲突和情绪走向
- 识别伏笔与回收点
- 分析信息差（读者知道什么 vs 角色知道什么）
- 检查节奏曲线（是否张弛有度）

输出格式：用表格或分层列表呈现结构骨架，附简要分析。`,
    },
    custom: {
      label: '自由',
      icon: '💬',
      prompt: '',  // 空提示词 = 自由对话模式
    },
  };

  // 默认工作目录（novel/ 目录）—— 绝对路径，匹配 server.js 的 resolvePath
  const DEFAULT_CWD = 'D:/novel/novel-agent/novel';
  const WORKSPACE_ROOT = DEFAULT_CWD.replace(/\/novel$/, '');
  // 小说项目根目录（每个小说是 novel/ 下的一个子目录）
  const NOVELS_ROOT = DEFAULT_CWD;

  const NOVEL_ASSET_DIRS = ['作品设定', '章节正文', '角色档案'];
  const SETTING_FILES = ['前文总结.md', '伏笔.md', '大纲图.md', '情节图谱.md'];
  const AGENT_SKILL_AGENT_KEYS = ['director', 'inspiration', 'explorer', 'writer', 'polisher'];

  // API 基地址
  const API_BASE = new URLSearchParams(window.location.search).get('apiBase') || localStorage.getItem('novel:apiBase') || 'http://127.0.0.1:8000/api/v1';

  function formatApiFetchError(err) {
    const raw = String(err?.message || err || '请求失败');
    if (/Failed to fetch|NetworkError|Load failed|fetch/i.test(raw)) {
      return `Python 后端未连接：${API_BASE} 不可用。请先启动 server.py（默认 8000 端口）后再发起对话。`;
    }
    if (/^HTTP\s+\d+/i.test(raw)) {
      return `后端接口返回异常：${raw}。当前连接地址为 ${API_BASE}，请确认 Python 后端路由已启动。`;
    }
    return raw;
  }

  function memoryQuery(fileName) {
    const params = new URLSearchParams({ file: fileName });
    if (state.currentNovel) params.set('novelPath', state.currentNovel);
    return params.toString();
  }

  // ────────────────────────────────
  // 1. 工具函数
  // ────────────────────────────────
  function $(sel) { return document.querySelector(sel); }
  function $$(sel) { return document.querySelectorAll(sel); }
  const $id = (id) => document.getElementById(id);

  /** 显示 Toast 提示 */
  function toast(msg, duration = 2500) {
    const el = $id('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add('hidden'), duration);
  }

  async function pickFiles(accept = "*/*", multiple = false) {
    return new Promise(resolve => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = accept;
      input.multiple = multiple;
      input.style.display = "none";
      input.addEventListener("change", () => {
        const files = Array.from(input.files || []);
        input.remove();
        resolve(files);
      }, { once: true });
      document.body.appendChild(input);
      input.click();
    });
  }


  function fileToText(file) {
    return file.text();
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
      reader.readAsDataURL(file);
    });
  }

  /** 格式化时间 */
  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 生成唯一 ID */
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /** HTML 转义 */
  function esc(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
  }

  /** 将 base64 转 data URL */
  function toDataURL(base64, mime) {
    return `data:${mime || 'image/png'};base64,${base64}`;
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function normalizePath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  const Skeleton = {
    lines(count = 5, extraClass = '') {
      return Array.from({ length: count }, (_, i) => {
        const width = [78, 58, 86, 64, 72, 52][i % 6];
        return `<div class="skeleton-line ${extraClass}" style="width:${width}%"></div>`;
      }).join('');
    },

    tree(count = 6) {
      return `<div class="tree-loading" id="tree-loading" aria-label="目录加载中">${this.lines(count, 'tree-skeleton-line')}</div>`;
    },

    settings(label = '加载中') {
      return `<div class="settings-loading" aria-label="${esc(label)}">${this.lines(4, 'settings-skeleton-line')}</div>`;
    },
  };

  const ThemeManager = {
    KEY: 'novelagent-theme',
    modes: ['system', 'dark', 'light'],
    media: window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null,

    init() {
      const saved = localStorage.getItem(this.KEY) || 'system';
      this.apply(this.modes.includes(saved) ? saved : 'system', false);
      if (this.media) {
        const onChange = () => {
          if ((localStorage.getItem(this.KEY) || 'system') === 'system') this.apply('system', false);
        };
        if (this.media.addEventListener) this.media.addEventListener('change', onChange);
        else if (this.media.addListener) this.media.addListener(onChange);
      }
    },

    bind() {
      $$('input[name="theme-mode"]').forEach(input => {
        input.onchange = () => {
          if (input.checked) this.apply(input.value, true);
        };
      });
      this.syncInputs(localStorage.getItem(this.KEY) || 'system');
    },

    apply(mode, persist = true) {
      const next = this.modes.includes(mode) ? mode : 'system';
      const resolved = next === 'system'
        ? (this.media && this.media.matches ? 'light' : 'dark')
        : next;
      document.body.dataset.theme = resolved;
      document.documentElement.toggleAttribute('data-theme-manual', next !== 'system');
      if (persist) localStorage.setItem(this.KEY, next);
      this.syncInputs(next);
    },

    syncInputs(mode) {
      const next = this.modes.includes(mode) ? mode : 'system';
      $$('input[name="theme-mode"]').forEach(input => {
        input.checked = input.value === next;
      });
    },
  };

  const ModalManager = {
    focusableSelector: 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    lastFocused: null,

    init() {
      this.observer = new MutationObserver(mutations => {
        mutations.forEach(mutation => {
          if (mutation.attributeName !== 'class') return;
          const modal = mutation.target;
          if (!modal.classList.contains('modal-overlay')) return;
          if (!modal.classList.contains('hidden')) this.onOpen(modal);
          else this.onClose();
        });
      });
      $$('.modal-overlay').forEach(modal => this.observer.observe(modal, { attributes: true }));
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') this.trapTab(e);
      });
    },

    active() {
      const open = [...$$('.modal-overlay')].filter(modal => !modal.classList.contains('hidden'));
      return open.length ? open[open.length - 1] : null;
    },

    onOpen(modal) {
      this.lastFocused = document.activeElement;
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('role', 'dialog');
      requestAnimationFrame(() => {
        const first = modal.querySelector(this.focusableSelector);
        if (first) first.focus();
      });
    },

    onClose() {
      const open = this.active();
      if (!open && this.lastFocused && document.contains(this.lastFocused)) {
        this.lastFocused.focus();
      }
    },

    trapTab(e) {
      const modal = this.active();
      if (!modal) return;
      const nodes = [...modal.querySelectorAll(this.focusableSelector)]
        .filter(node => node.offsetParent !== null || node === document.activeElement);
      if (!nodes.length) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    },
  };

  function setSettingsPage(key = 'model') {
    $$('.settings-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.settingsTab === key));
    $$('.settings-page').forEach(page => page.classList.toggle('active', page.dataset.settingsPage === key));
    if (key === 'skills') SettingsManager.loadSkills();
    if (key === 'mcp') SettingsManager.loadMcp();
    if (key === 'author-memory') AuthorMemorySettings.load();
    if (key === 'materials') MaterialCenter.load(true);
  }

  function openSettings(key = 'model') {
    setSettingsPage(key);
    $id('modal-config').classList.remove('hidden');
  }

  function debounce(fn, delay = 450) {
    let timer = null;
    return function (...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), delay);
    };
  }

  function basenameFromPath(p) {
    const s = normalizePath(p);
    const idx = s.lastIndexOf('/');
    return idx === -1 ? s : s.slice(idx + 1);
  }

  function uniqueStrings(values) {
    const seen = new Set();
    const out = [];
    (values || []).forEach(value => {
      const text = String(value || '').trim();
      const key = text.toLowerCase();
      if (!text || seen.has(key)) return;
      seen.add(key);
      out.push(text);
    });
    return out;
  }

  function guessChapterTargets(text, explicitChapter) {
    const values = [];
    if (explicitChapter) values.push(String(explicitChapter));
    String(text || '').replace(/(?:第\s*)?(\d{1,4})\s*[章节章回]|chapter[_-]?(\d{1,4})/gi, (_, a, b) => {
      values.push(a || b);
      return '';
    });
    return uniqueStrings(values).slice(0, 4);
  }

  function guessSceneTargets(text) {
    const values = [];
    String(text || '').split(/[\n，。；;,.、]/).forEach(part => {
      const s = part.trim();
      if (!s) return;
      const m = s.match(/(?:场景|地点|舞台|情境|桥段)[:：\s]+([^\n，。；;,.、]{2,24})/);
      if (m) values.push(m[1].trim());
    });
    return uniqueStrings(values).slice(0, 4);
  }

  function currentCharacterTargets(text) {
    const values = [];
    const active = state.activeCharacterId || CharacterManager?.current?.name || CharacterManager?.current?.id || '';
    if (active) values.push(active);
    (state.characters || []).forEach(item => {
      const name = item.name || item.id || '';
      if (name && String(text || '').includes(name)) values.push(name);
    });
    return uniqueStrings(values).slice(0, 6);
  }

  function materialItemSummary(item) {
    return String(item.reusable_pattern || item.content || item.title || '').trim().replace(/\s+/g, ' ').slice(0, 220);
  }

  function buildMaterialContextText(items, bindings = []) {
    const picked = (items || []).filter(Boolean);
    if (!picked.length) return '';
    const lines = picked.map((item, index) => {
      const matched = (bindings || [])
        .filter(b => b.material_id === item.id)
        .map(b => [b.target?.type, b.target?.label || b.target?.id || b.target?.chapter || b.target?.scene].filter(Boolean).join(':'))
        .filter(Boolean);
      return (index + 1) + '. ' + (item.title || '未命名素材') + '（' + (item.category_name || item.category || '素材') + (matched.length ? ' · ' + uniqueStrings(matched).slice(0, 3).join('、') : '') + '）：' + materialItemSummary(item);
    });
    return [
      '【绑定素材参考】',
      '以下素材只用于写法、节奏、表达方式参考；不得覆盖当前小说既有事实、角色状态、时间线或连续性文件。',
      ...lines,
    ].join(String.fromCharCode(10));
  }

  async function loadWritingMaterialContext(options = {}) {
    if (!state.currentNovel) return { ok: true, items: [], bindings: [], text: '' };
    const sourceText = String(options.text || '');
    const characters = uniqueStrings([...(options.characters || []), ...currentCharacterTargets(sourceText)]).slice(0, 6);
    const chapters = uniqueStrings([...(options.chapters || []), ...guessChapterTargets(sourceText, options.chapter)]).slice(0, 4);
    const scenes = uniqueStrings([...(options.scenes || []), ...guessSceneTargets(sourceText)]).slice(0, 4);
    const queries = [];
    characters.forEach(targetId => queries.push({ targetType: 'character', targetId }));
    chapters.forEach(targetId => queries.push({ targetType: 'chapter', targetId }));
    scenes.forEach(targetId => queries.push({ targetType: 'scene', targetId }));
    if (!queries.length && sourceText.trim()) {
      const keywords = uniqueStrings(sourceText.match(/[\u4e00-\u9fa5A-Za-z0-9_-]{2,}/g) || []).slice(0, 4);
      if (keywords.length) queries.push({ q: keywords.join(' ') });
    }
    const byId = new Map();
    const bindings = [];
    for (const query of queries.slice(0, 10)) {
      const params = new URLSearchParams({ novelPath: state.currentNovel, ...query });
      try {
        const res = await fetch('/api/material-bindings/related?' + params.toString());
        const data = await res.json();
        if (!data.ok) continue;
        (data.items || []).forEach(item => { if (item.id && !byId.has(item.id)) byId.set(item.id, item); });
        (data.bindings || []).forEach(item => bindings.push(item));
      } catch (err) {
        console.warn('[MaterialContext] related materials failed:', err);
      }
    }
    const items = [...byId.values()].slice(0, 5);
    if (!items.length) return { ok: true, items: [], bindings, text: '', targets: { characters, chapters, scenes } };
    return { ok: true, items, bindings, text: buildMaterialContextText(items, bindings), targets: { characters, chapters, scenes } };
  }

  function appendMaterialContext(base, materialContext) {
    const addition = materialContext && materialContext.text ? materialContext.text : '';
    if (!addition) return base || '';
    return [base || '', addition].filter(Boolean).join('\n\n');
  }

  function normalizeAgentSkillBindings(value) {
    const normalized = AGENT_SKILL_AGENT_KEYS.reduce((acc, key) => {
      acc[key] = [];
      return acc;
    }, {});
    if (!value || typeof value !== 'object') return normalized;
    AGENT_SKILL_AGENT_KEYS.forEach((key) => {
      const raw = Array.isArray(value[key]) ? value[key] : [];
      normalized[key] = Array.from(new Set(
        raw
          .filter(item => typeof item === 'string')
          .map(item => item.trim())
          .filter(Boolean)
      )).sort();
    });
    return normalized;
  }

  function getAgentSkillBindingsPayload() {
    if (window.SettingsManager && window.SettingsManager.bindings) {
      return normalizeAgentSkillBindings(window.SettingsManager.bindings);
    }
    try {
      return normalizeAgentSkillBindings(JSON.parse(localStorage.getItem('novel:agentSkillBindings') || '{}'));
    } catch {
      return normalizeAgentSkillBindings({});
    }
  }

  const MaterialContextPreview = {
    _seq: { chat: 0, workflow: 0 },

    init() {
      state.materialPreview = {
        chat: this.blank('chat'),
        workflow: this.blank('workflow'),
      };
      this.render('chat');
      this.render('workflow');
    },

    blank(scope) {
      return {
        scope,
        signature: '',
        context: null,
        excludedIds: new Set(),
        loading: false,
        needsConfirm: false,
        error: '',
      };
    },

    get(scope) {
      if (!state.materialPreview) this.init();
      if (!state.materialPreview[scope]) state.materialPreview[scope] = this.blank(scope);
      return state.materialPreview[scope];
    },

    signature(scope, options = {}) {
      if (scope === 'workflow') {
        return [state.currentNovel || '', String(options.chapter || ''), String(options.text || '').trim()].join(String.fromCharCode(10));
      }
      return [state.currentNovel || '', String(options.text || '').trim()].join(String.fromCharCode(10));
    },

    targetEl(scope) {
      return scope === 'workflow' ? $id('workflow-material-preview') : $id('material-context-preview');
    },

    options(scope) {
      if (scope === 'workflow') {
        return {
          text: $id('wf-context')?.value || '',
          chapter: parseInt($id('wf-chapter')?.value, 10) || 1,
        };
      }
      return { text: $id('chat-input')?.value || '' };
    },

    schedule(scope) {
      if (!this._debounced) {
        this._debounced = {
          chat: debounce(() => this.refresh('chat'), 550),
          workflow: debounce(() => this.refresh('workflow'), 550),
        };
      }
      this._debounced[scope]?.();
    },

    async refresh(scope, options = this.options(scope), force = false) {
      const entry = this.get(scope);
      const signature = this.signature(scope, options);
      if (!force && signature === entry.signature && entry.context) return entry.context;
      if (!String(options.text || '').trim() && scope === 'chat') {
        entry.signature = signature;
        entry.context = { ok: true, items: [], bindings: [], text: '' };
        entry.excludedIds = new Set();
        entry.needsConfirm = false;
        entry.error = '';
        this.render(scope);
        return entry.context;
      }
      const seq = (this._seq[scope] || 0) + 1;
      this._seq[scope] = seq;
      entry.signature = signature;
      entry.loading = true;
      entry.error = '';
      this.render(scope);
      try {
        const context = await loadWritingMaterialContext(options);
        if (seq !== this._seq[scope]) return entry.context;
        entry.context = context;
        entry.excludedIds = new Set([...entry.excludedIds].filter(id => (context.items || []).some(item => item.id === id)));
        entry.loading = false;
        entry.needsConfirm = false;
        this.render(scope);
        return context;
      } catch (err) {
        if (seq !== this._seq[scope]) return entry.context;
        entry.loading = false;
        entry.error = err.message || '素材预览失败';
        this.render(scope);
        return entry.context || { ok: false, items: [], bindings: [], text: '' };
      }
    },

    toggle(scope, id, checked) {
      const entry = this.get(scope);
      if (!id) return;
      if (checked) entry.excludedIds.delete(id);
      else entry.excludedIds.add(id);
      entry.needsConfirm = true;
      this.render(scope);
    },

    openMaterial(scope, id, mode = 'detail') {
      const entry = this.get(scope);
      const item = (entry.context?.items || []).find(x => x.id === id);
      if (!item || !window.MaterialCenter) {
        toast('素材暂不可打开');
        return;
      }
      MaterialCenter.focusItem(item, { mode });
    },

    selectedContext(scope) {
      const entry = this.get(scope);
      const context = entry.context || { ok: true, items: [], bindings: [], text: '' };
      const items = (context.items || []).filter(item => item && !entry.excludedIds.has(item.id));
      const itemIds = new Set(items.map(item => item.id));
      const bindings = (context.bindings || []).filter(item => !item.material_id || itemIds.has(item.material_id));
      return {
        ...context,
        items,
        bindings,
        text: buildMaterialContextText(items, bindings),
      };
    },

    async ensure(scope, options = this.options(scope), requireVisibleConfirm = false) {
      const entry = this.get(scope);
      const signature = this.signature(scope, options);
      const hadVisiblePreview = signature === entry.signature && entry.context && (entry.context.items || []).length;
      if (signature !== entry.signature || !entry.context) {
        await this.refresh(scope, options, true);
      }
      const current = this.get(scope);
      if (requireVisibleConfirm && current.context && (current.context.items || []).length && !hadVisiblePreview && !current.needsConfirm) {
        current.needsConfirm = true;
        this.render(scope);
        return { confirmed: false, context: this.selectedContext(scope) };
      }
      current.needsConfirm = false;
      this.render(scope);
      return { confirmed: true, context: this.selectedContext(scope) };
    },

    render(scope) {
      const el = this.targetEl(scope);
      if (!el) return;
      const entry = this.get(scope);
      const context = entry.context;
      const items = context?.items || [];
      if (!entry.loading && !entry.error && !items.length) {
        el.classList.add('hidden');
        el.innerHTML = '';
        return;
      }
      el.classList.remove('hidden');
      if (entry.loading) {
        el.innerHTML = '<div class="material-context-head"><span>素材命中</span><em>检索中...</em></div>';
        return;
      }
      if (entry.error) {
        el.innerHTML = '<div class="material-context-head"><span>素材命中</span><em class="material-context-error">' + esc(entry.error) + '</em></div>';
        return;
      }
      const selectedCount = items.filter(item => !entry.excludedIds.has(item.id)).length;
      const targetParts = [];
      const targets = context?.targets || {};
      if (targets.characters?.length) targetParts.push('角色 ' + targets.characters.join('、'));
      if (targets.chapters?.length) targetParts.push('章节 ' + targets.chapters.join('、'));
      if (targets.scenes?.length) targetParts.push('场景 ' + targets.scenes.join('、'));
      const hint = entry.needsConfirm ? '再点发送确认注入' : '将随请求注入';
      const list = items.map(item => {
        const checked = !entry.excludedIds.has(item.id);
        const summary = materialItemSummary(item);
        const category = item.category_name || item.category || '素材';
        return '<label class="material-context-item' + (checked ? '' : ' muted') + '">' +
          '<input type="checkbox" data-scope="' + scope + '" data-material-id="' + esc(item.id) + '" ' + (checked ? 'checked' : '') + ' />' +
          '<span class="material-context-main"><strong>' + esc(item.title || '未命名素材') + '</strong>' +
          '<small>' + esc(category) + (summary ? ' · ' + esc(summary) : '') + '</small></span>' +
          '<span class="material-context-actions">' +
            '<button type="button" title="打开素材" data-material-preview-action="open" data-scope="' + scope + '" data-material-id="' + esc(item.id) + '">打开</button>' +
            '<button type="button" title="管理绑定" data-material-preview-action="bind" data-scope="' + scope + '" data-material-id="' + esc(item.id) + '">绑定</button>' +
          '</span>' +
          '</label>';
      }).join('');
      el.innerHTML = '<div class="material-context-head"><span>命中素材 ' + selectedCount + '/' + items.length + '</span><em>' + esc(targetParts.join(' · ') || hint) + '</em></div>' +
        '<div class="material-context-list">' + list + '</div>' +
        (entry.needsConfirm ? '<div class="material-context-confirm">已更新素材选择，' + hint + '</div>' : '');
    },
  };

  function dirnameFromPath(p) {
    const s = normalizePath(p);
    const idx = s.lastIndexOf('/');
    if (idx === -1) return '';
    const parent = s.slice(0, idx);
    if (/^[A-Za-z]:$/.test(parent)) return `${parent}/`;
    return parent || '/';
  }

  function highlightText(text, query) {
    const source = String(text || '');
    const q = String(query || '').trim();
    if (!q) return esc(source);
    const lower = source.toLowerCase();
    const needle = q.toLowerCase();
    let cursor = 0;
    let out = '';
    let idx = lower.indexOf(needle, cursor);
    while (idx !== -1) {
      out += esc(source.slice(cursor, idx));
      out += `<span class="search-result-match">${esc(source.slice(idx, idx + q.length))}</span>`;
      cursor = idx + q.length;
      idx = lower.indexOf(needle, cursor);
    }
    out += esc(source.slice(cursor));
    return out;
  }



  // ────────────────────────────────
  // 1b. 自由拖拽布局
  // ────────────────────────────────
  const LayoutResizer = {
    STORAGE_KEY: 'novel:panelLayout:v2',
    MIN: { session: 240, chat: 340, editor: 360, files: 320 },
    DEFAULT_FIXED: { session: 286, files: 360 },
    RESIZER_TOTAL: 18,
    KEYS: ['session', 'chat', 'editor', 'files'],
    sizes: null,
    app: null,
    _resizeTimer: null,
    _drag: null,
    _onMove: null,
    _onUp: null,

    init() {
      this.app = $id('app');
      if (!this.app) return;
      this.restore();
      this.apply();
      $$('.layout-resizer').forEach(handle => {
        handle.addEventListener('pointerdown', (e) => this.startDrag(e, handle));
        handle.addEventListener('dblclick', (e) => {
          e.preventDefault();
          this.reset();
        });
      });
      window.addEventListener('resize', () => {
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => {
          this.sizes = this.normalize(this.sizes);
          this.apply();
          this.save();
        }, 120);
      });
    },

    availableWidth() {
      const rect = this.app?.getBoundingClientRect();
      const width = rect?.width || window.innerWidth || 1280;
      return Math.max(320, width - this.RESIZER_TOTAL);
    },

    defaultSizes(available = this.availableWidth()) {
      const session = this.DEFAULT_FIXED.session;
      const files = this.DEFAULT_FIXED.files;
      const rest = Math.max(this.MIN.chat + this.MIN.editor, available - session - files);
      const chat = Math.max(this.MIN.chat, Math.round(rest * 0.53));
      const editor = Math.max(this.MIN.editor, rest - chat);
      return { session, chat, editor, files };
    },

    normalize(input) {
      const available = this.availableWidth();
      const base = this.defaultSizes(available);
      const sizes = {};
      this.KEYS.forEach(key => {
        const raw = Number(input?.[key]);
        sizes[key] = Number.isFinite(raw) && raw > 0 ? raw : base[key];
        sizes[key] = Math.max(this.MIN[key], sizes[key]);
      });

      let total = this.sum(sizes);
      if (total > available) {
        let overflow = total - available;
        for (const key of ['chat', 'editor', 'session', 'files']) {
          const reducible = Math.max(0, sizes[key] - this.MIN[key]);
          const take = Math.min(reducible, overflow);
          sizes[key] -= take;
          overflow -= take;
          if (overflow <= 0) break;
        }
      }

      total = this.sum(sizes);
      if (total < available) {
        const extra = available - total;
        sizes.chat += Math.floor(extra / 2);
        sizes.editor += extra - Math.floor(extra / 2);
      }

      this.KEYS.forEach(key => { sizes[key] = Math.round(sizes[key]); });
      return sizes;
    },

    sum(sizes) {
      return this.KEYS.reduce((total, key) => total + Number(sizes[key] || 0), 0);
    },

    restore() {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(this.STORAGE_KEY) || 'null'); }
      catch { saved = null; }
      this.sizes = this.normalize(saved);
    },

    apply() {
      if (!this.app || !this.sizes) return;
      this.app.style.setProperty('--panel-w-session', this.sizes.session + 'px');
      this.app.style.setProperty('--panel-w-chat', this.sizes.chat + 'px');
      this.app.style.setProperty('--panel-w-editor', this.sizes.editor + 'px');
      this.app.style.setProperty('--panel-w-files', this.sizes.files + 'px');
    },

    save() {
      if (!this.sizes) return;
      try { localStorage.setItem(this.STORAGE_KEY, JSON.stringify(this.sizes)); }
      catch { /* ignore storage failures */ }
    },

    reset() {
      try { localStorage.removeItem(this.STORAGE_KEY); } catch { /* ignore storage failures */ }
      this.sizes = this.normalize(null);
      this.apply();
      toast('布局已恢复默认');
    },

    startDrag(e, handle) {
      if (e.button !== 0) return;
      const left = handle.dataset.left;
      const right = handle.dataset.right;
      if (!left || !right || !this.KEYS.includes(left) || !this.KEYS.includes(right)) return;
      if (this.app.classList.contains('sessions-collapsed') && left === 'session') return;
      if (this.app.classList.contains('files-collapsed') && right === 'files') return;

      e.preventDefault();
      this.sizes = this.normalize(this.sizes);
      const pairTotal = this.sizes[left] + this.sizes[right];
      if (pairTotal <= this.MIN[left] + this.MIN[right]) return;

      this._drag = {
        left,
        right,
        pairTotal,
        startX: e.clientX,
        startLeft: this.sizes[left],
        handle,
      };
      handle.classList.add('active');
      document.body.classList.add('layout-resizing');
      try { handle.setPointerCapture(e.pointerId); } catch { /* pointer capture is optional */ }
      this._onMove = (ev) => this.moveDrag(ev);
      this._onUp = () => this.endDrag();
      window.addEventListener('pointermove', this._onMove);
      window.addEventListener('pointerup', this._onUp, { once: true });
      window.addEventListener('pointercancel', this._onUp, { once: true });
    },

    moveDrag(e) {
      if (!this._drag) return;
      const { left, right, pairTotal, startX, startLeft } = this._drag;
      const minLeft = this.MIN[left];
      const maxLeft = pairTotal - this.MIN[right];
      const nextLeft = Math.min(maxLeft, Math.max(minLeft, startLeft + e.clientX - startX));
      this.sizes[left] = Math.round(nextLeft);
      this.sizes[right] = Math.round(pairTotal - nextLeft);
      this.apply();
    },

    endDrag() {
      if (this._onMove) window.removeEventListener('pointermove', this._onMove);
      document.body.classList.remove('layout-resizing');
      this._drag?.handle?.classList.remove('active');
      this._drag = null;
      this._onMove = null;
      this._onUp = null;
      this.sizes = this.normalize(this.sizes);
      this.apply();
      this.save();
    },
  };

  // ────────────────────────────────
  // 2. 模型配置模块
  // ────────────────────────────────
  const ModelConfig = {
    _models: [],   // 当前获取的远端模型列表（统一或当前 agent）
    _currentAgent: 'director', // 当前分 Agent 标签

    DEFAULT_AGENT_CONFIG: { url: '', model: '', key: '', provider: 'openai', temperature: 0.7 },

    ensureAgentDefaults() {
      state.modelConfig.agents = state.modelConfig.agents || {};
      ['director', 'inspiration', 'explorer', 'writer', 'polisher'].forEach(agent => {
        state.modelConfig.agents[agent] = { ...this.DEFAULT_AGENT_CONFIG, ...(state.modelConfig.agents[agent] || {}) };
      });
    },

    AGENT_DESC: {
      inspiration: 'Inspiration：灵感处理，提炼素材、脑洞、图片氛围和故事种子。',
      director: 'Director：导演，决定章节结构、节奏与视角。',
      explorer: 'Explorer：探索者，扩展世界观、角色关系与伏笔。',
      writer: 'Writer：写作者，负责生成章节正文。',
      polisher: 'Polisher：润色者，负责去 AI 味、风格统一与逻辑检查。',
    },

    load() {
      try {
        const raw = localStorage.getItem('novel:modelConfig');
        if (raw) {
          const parsed = JSON.parse(raw);
          // 兼容旧版：旧版只有 url/model/key/provider 四个字段
          if (parsed && !parsed.mode && (parsed.url || parsed.model || parsed.key)) {
            state.modelConfig.mode = 'unified';
            state.modelConfig.unified = {
              url: parsed.url || '',
              model: parsed.model || '',
              key: parsed.key || '',
              provider: parsed.provider || 'openai',
            };
          } else if (parsed) {
            Object.assign(state.modelConfig, parsed);
          }
        }
      } catch (e) { console.error('[ModelConfig] load failed', e); }
      this.ensureAgentDefaults();
      this.updateUI();
    },

    /** 从输入框收集配置到 state */
    collect() {
      state.modelConfig.mode = $id('cfg-mode-unified').checked ? 'unified' : 'per-agent';
      if (state.modelConfig.mode === 'unified') {
        state.modelConfig.unified = {
          url: $id('cfg-url').value.trim(),
          model: $id('cfg-model').value.trim(),
          key: $id('cfg-key').value.trim(),
          provider: $id('cfg-provider').value,
        };
      } else {
        state.modelConfig.agents[this._currentAgent] = {
          url: $id('cfg-agent-url').value.trim(),
          model: $id('cfg-agent-model').value.trim(),
          key: $id('cfg-agent-key').value.trim(),
          provider: $id('cfg-agent-provider').value,
          temperature: parseFloat($id('cfg-agent-temperature').value) || 0.7,
        };
      }
    },

    save() {
      this.collect();
      localStorage.setItem('novel:modelConfig', JSON.stringify(state.modelConfig));
      this.updateUI();
      toast('✅ 模型配置已保存');
    },

    updateUI() {
      const cfg = state.modelConfig;
      // 模式切换
      const isUnified = cfg.mode === 'unified';
      $id('cfg-mode-unified').checked = isUnified;
      $id('cfg-mode-agents').checked = !isUnified;
      $id('cfg-unified-panel').classList.toggle('hidden', !isUnified);
      $id('cfg-agents-panel').classList.toggle('hidden', isUnified);

      // 统一模式
      const u = cfg.unified || {};
      $id('cfg-url').value = u.url || '';
      $id('cfg-model').value = u.model || '';
      $id('cfg-key').value = u.key || '';
      $id('cfg-provider').value = u.provider || 'openai';

      // 分 Agent 模式
      this._currentAgent = this._currentAgent || 'director';
      const a = cfg.agents[this._currentAgent] || {};
      $id('cfg-agent-url').value = a.url || '';
      $id('cfg-agent-model').value = a.model || '';
      $id('cfg-agent-key').value = a.key || '';
      $id('cfg-agent-provider').value = a.provider || 'openai';
      $id('cfg-agent-temperature').value = typeof a.temperature === 'number' ? a.temperature : 0.7;
      $id('cfg-agent-desc').textContent = this.AGENT_DESC[this._currentAgent];
      $$('.cfg-agent-tab').forEach(el => el.classList.toggle('active', el.dataset.agent === this._currentAgent));
      this.hideAgentModelsBox();

      // 状态栏：统一显示是否已配置
      const statusEl = $id('model-status');
      const isReady = (c) => c.url && c.model && (c.key || c.provider === 'local');
      if (isUnified) {
        if (isReady(u)) {
          statusEl.innerHTML = '<span class="dot dot-ok"></span> 已配置 · ' + esc(u.model);
          state.isModelReady = true;
        } else {
          statusEl.innerHTML = '<span class="dot dot-warn"></span> 未配置模型';
          state.isModelReady = false;
        }
      } else {
        const ready = Object.entries(cfg.agents).filter(([name, c]) => isReady(c));
        if (ready.length === 4) {
          statusEl.innerHTML = '<span class="dot dot-ok"></span> 分 Agent 已配置（4/4）';
          state.isModelReady = true;
        } else {
          statusEl.innerHTML = `<span class="dot dot-warn"></span> 分 Agent 配置中（${ready.length}/4）`;
          state.isModelReady = ready.length > 0;
        }
      }
      $id('chat-input').placeholder = state.isModelReady
        ? '输入你的创作需求... (Enter 发送)'
        : '请先配置 AI 模型...';
    },

    switchMode(mode) {
      state.modelConfig.mode = mode;
      this.updateUI();
    },

    switchAgent(agent) {
      this.collect(); // 保存当前 agent 的输入
      this._currentAgent = agent;
      this._models = [];
      this.hideUnifiedModelsBox();
      this.updateUI();
    },

    hideUnifiedModelsBox() {
      $id('cfg-models-box').classList.add('hidden');
      $id('cfg-models-status').textContent = '填写 API 地址和 Key 后点击获取';
      $id('cfg-models-list').innerHTML = '';
      $id('cfg-models-filter').value = '';
    },

    hideAgentModelsBox() {
      $id('cfg-agent-models-box').classList.add('hidden');
      $id('cfg-agent-models-status').textContent = '填写 API 地址和 Key 后点击获取';
      $id('cfg-agent-models-list').innerHTML = '';
      $id('cfg-agent-models-filter').value = '';
    },

    /** 获取当前要测试/获取模型的配置（统一或当前 agent） */
    _activeTarget() {
      if (state.modelConfig.mode === 'unified') return state.modelConfig.unified;
      return state.modelConfig.agents[this._currentAgent];
    },

    /** 根据密钥和网址浏览可用模型列表（走后端代理，绕过 CORS） */
    async fetchModels(isAgent) {
      this.collect();
      const c = this._activeTarget();
      if (!c) { toast('❌ 请先选择 Agent'); return; }
      if (!c.url) { toast('❌ 请先填写 API 地址'); return; }
      if (!c.key && c.provider !== 'local') {
        toast('❌ 请先填写 API Key（本地 Ollama 可留空）'); return;
      }

      const suffix = isAgent ? '-agent' : '';
      const box = $id(`cfg${suffix}-models-box`);
      const status = $id(`cfg${suffix}-models-status`);
      const listEl = $id(`cfg${suffix}-models-list`);
      const fetchBtn = $id(isAgent ? 'cfg-agent-fetch-models' : 'cfg-fetch-models');
      box.classList.remove('hidden');
      status.textContent = '⏳ 正在获取模型列表…';
      status.className = 'models-status loading';
      listEl.innerHTML = '';
      fetchBtn.disabled = true;

      try {
        const res = await fetch('/api/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base_url: c.url, api_key: c.key, provider: c.provider }),
        });
        const data = await res.json();
        if (!data.ok) {
          status.textContent = '❌ ' + (data.error || '获取失败');
          status.className = 'models-status error';
          this._models = [];
          this.renderModels(isAgent);
          if (data.triedUrl) {
            listEl.innerHTML = `<div class="models-empty">已尝试: ${esc(data.triedUrl)}</div>`;
          }
          return;
        }
        this._models = data.models || [];
        status.textContent = `✅ 获取到 ${data.count} 个模型，点击选择`;
        status.className = 'models-status ok';
        this.renderModels(isAgent);
      } catch (e) {
        status.textContent = '❌ 请求失败: ' + e.message;
        status.className = 'models-status error';
      } finally {
        fetchBtn.disabled = false;
      }
    },

    renderModels(isAgent) {
      const suffix = isAgent ? '-agent' : '';
      const listEl = $id(`cfg${suffix}-models-list`);
      const filter = ($id(`cfg${suffix}-models-filter`).value || '').toLowerCase();
      const inputId = isAgent ? 'cfg-agent-model' : 'cfg-model';
      const current = ($id(inputId).value || '').toLowerCase();
      const filtered = this._models.filter(m => !filter || String(m.id).toLowerCase().includes(filter));
      if (filtered.length === 0) {
        listEl.innerHTML = '<div class="models-empty">无匹配模型</div>';
        return;
      }
      listEl.innerHTML = filtered.map(m => {
        const sel = String(m.id).toLowerCase() === current ? ' selected' : '';
        return `<div class="model-item${sel}" data-id="${esc(m.id)}" title="${esc(m.owned_by || '')}">
          <span class="model-id">${esc(m.id)}</span>
          ${m.owned_by ? `<span class="model-owner">${esc(m.owned_by)}</span>` : ''}
        </div>`;
      }).join('');
    },

    /** 绑定模型列表的点击选择 + 过滤（事件委托） */
    bindModelList() {
      // 统一模型列表
      $id('cfg-models-list').addEventListener('click', (e) => {
        const item = e.target.closest('.model-item');
        if (!item) return;
        const id = item.dataset.id;
        $id('cfg-model').value = id;
        $id('cfg-models-list').querySelectorAll('.model-item').forEach(el => el.classList.remove('selected'));
        item.classList.add('selected');
        state.modelConfig.unified.model = id;
      });
      $id('cfg-models-filter').addEventListener('input', () => this.renderModels(false));

      // 分 Agent 模型列表
      $id('cfg-agent-models-list').addEventListener('click', (e) => {
        const item = e.target.closest('.model-item');
        if (!item) return;
        const id = item.dataset.id;
        $id('cfg-agent-model').value = id;
        $id('cfg-agent-models-list').querySelectorAll('.model-item').forEach(el => el.classList.remove('selected'));
        item.classList.add('selected');
        state.modelConfig.agents[this._currentAgent].model = id;
      });
      $id('cfg-agent-models-filter').addEventListener('input', () => this.renderModels(true));
    },

    async test() {
      this.collect();
      const c = this._activeTarget();
      if (!c || !c.url) { toast('❌ 请先填写 API 地址'); return; }
      toast('⏳ 正在测试连接…');
      try {
        const res = await fetch('/api/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base_url: c.url, api_key: c.key, provider: c.provider }),
        });
        const data = await res.json();
        if (data.ok) toast(`✅ 连接成功！可用模型 ${data.count} 个`);
        else toast(`❌ ${data.error || '连接失败'}`);
      } catch (e) {
        toast(`❌ 连接失败: ${e.message}`);
      }
    },

    /** 构造发送给后端的模型配置 payload */
    getPayload() {
      this.collect();
      if (state.modelConfig.mode === 'per-agent') {
        const payload = {};
        const unified = state.modelConfig.unified || {};
        for (const [name, c] of Object.entries(state.modelConfig.agents)) {
          payload[name] = {
            url: c.url || unified.url || '',
            key: c.key || unified.key || '',
            model: c.model || unified.model || '',
            provider: c.provider || unified.provider || 'openai',
            temperature: c.temperature,
          };
        }
        return { agent_llm_configs: payload };
      }
      return { llm_config: state.modelConfig.unified };
    },
  };

  const EmbeddingConfig = {
    KEY: 'novel:embeddingConfig',

    defaults() {
      return {
        provider: 'local',
        url: '',
        model: 'bge-m3',
        modelPreset: 'bge-m3',
        key: '',
        localProject: 'auto',
        topK: 8,
        scopes: { settings: true, chapters: true, characters: true, materials: false },
      };
    },

    load() {
      try {
        const raw = localStorage.getItem(this.KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        state.embeddingConfig = {
          ...this.defaults(),
          ...(parsed || {}),
          scopes: { ...this.defaults().scopes, ...((parsed && parsed.scopes) || {}) },
        };
      } catch {
        state.embeddingConfig = this.defaults();
      }
      this.updateUI();
    },

    collect() {
      const provider = document.querySelector('input[name="cfg-embedding-provider"]:checked')?.value || 'local';
      const preset = $id('cfg-embedding-model-preset')?.value || 'bge-m3';
      const customModel = $id('cfg-embedding-model')?.value.trim() || '';
      state.embeddingConfig = {
        provider,
        url: provider === 'third-party' ? ($id('cfg-embedding-url')?.value.trim() || '') : '',
        model: preset === 'custom' ? customModel : preset,
        modelPreset: preset,
        key: provider === 'third-party' ? ($id('cfg-embedding-key')?.value.trim() || '') : '',
        localProject: $id('cfg-embedding-local-project')?.value || 'auto',
        topK: Math.max(1, Math.min(30, Number($id('cfg-embedding-topk')?.value || 8) || 8)),
        scopes: {
          settings: !!$id('cfg-embedding-scope-settings')?.checked,
          chapters: !!$id('cfg-embedding-scope-chapters')?.checked,
          characters: !!$id('cfg-embedding-scope-characters')?.checked,
          materials: !!$id('cfg-embedding-scope-materials')?.checked,
        },
      };
      return state.embeddingConfig;
    },

    save() {
      this.collect();
      localStorage.setItem(this.KEY, JSON.stringify(state.embeddingConfig));
      if (state.embeddingConfig.provider === 'local') {
        this.updateStatus('向量模型配置已保存，正在检查本地检索项目...');
        this.checkLocalStatus();
      } else {
        this.updateStatus('第三方向量 API 配置已保存。');
      }
      toast('✅ 向量模型配置已保存');
    },

    updateUI() {
      const cfg = state.embeddingConfig || this.defaults();
      const set = (id, value) => { const el = $id(id); if (el) el.value = value ?? ''; };
      const provider = cfg.provider || 'local';
      const localRadio = $id('cfg-embedding-provider-local');
      const thirdRadio = $id('cfg-embedding-provider-third-party');
      if (localRadio) localRadio.checked = provider !== 'third-party';
      if (thirdRadio) thirdRadio.checked = provider === 'third-party';
      set('cfg-embedding-local-project', cfg.localProject || 'auto');
      const preset = cfg.modelPreset || (['bge-m3', 'nomic-embed-text', 'text-embedding-3-small', 'text-embedding-3-large'].includes(cfg.model) ? cfg.model : 'custom');
      set('cfg-embedding-model-preset', preset);
      set('cfg-embedding-url', cfg.url || '');
      set('cfg-embedding-model', preset === 'custom' ? (cfg.model || '') : '');
      set('cfg-embedding-key', cfg.key || '');
      set('cfg-embedding-topk', cfg.topK || 8);
      const scopes = { ...this.defaults().scopes, ...(cfg.scopes || {}) };
      if ($id('cfg-embedding-scope-settings')) $id('cfg-embedding-scope-settings').checked = !!scopes.settings;
      if ($id('cfg-embedding-scope-chapters')) $id('cfg-embedding-scope-chapters').checked = !!scopes.chapters;
      if ($id('cfg-embedding-scope-characters')) $id('cfg-embedding-scope-characters').checked = !!scopes.characters;
      if ($id('cfg-embedding-scope-materials')) $id('cfg-embedding-scope-materials').checked = !!scopes.materials;
      this.updateModeUI();
      this.updateStatus(cfg.model ? ('当前向量模型：' + cfg.model + ' · Top K ' + (cfg.topK || 8)) : '尚未配置向量模型。');
    },

    updateStatus(text) {
      const el = $id('embedding-status');
      if (el) el.textContent = text;
    },

    updateModeUI() {
      const provider = document.querySelector('input[name="cfg-embedding-provider"]:checked')?.value || 'local';
      const isThirdParty = provider === 'third-party';
      $$('.embedding-third-party-field').forEach(el => el.classList.toggle('hidden', !isThirdParty));
      $$('.embedding-local-field').forEach(el => el.classList.toggle('hidden', isThirdParty));
      const modelInput = $id('cfg-embedding-model');
      const preset = $id('cfg-embedding-model-preset')?.value || 'bge-m3';
      if (modelInput) modelInput.classList.toggle('hidden', preset !== 'custom');
      if (!isThirdParty) {
        this.updateStatus(state.currentNovel
          ? '本地检索模式：将启动/使用当前小说的 QMD 本地索引，并自动选择可用向量模型。'
          : '本地检索模式：请选择小说后再检查或重建索引。');
      } else {
        this.updateStatus('第三方模式：请填写 Embedding API 地址、API Key 和模型名。');
      }
    },

    async checkLocalStatus() {
      if (!state.currentNovel) {
        this.updateStatus('本地检索模式：请选择小说后再检查本地索引。');
        return;
      }
      try {
        this.updateStatus('正在检查本地检索项目...');
        const res = await fetch(`${API_BASE}/qmd/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ novel_path: state.currentNovel }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || data.message || '检查失败');
        const count = data.document_count ?? 0;
        const exists = data.lite_index?.exists ? '已有索引' : '未生成索引';
        this.updateStatus(`本地 QMD 已连接：${exists} · 可检索文档 ${count} 条。`);
      } catch (err) {
        this.updateStatus('本地检索项目未就绪：' + err.message);
      }
    },

    rebuildIndex() {
      this.collect();
      if (!state.currentNovel) {
        this.updateStatus('请先选择小说项目，再重建索引。');
        toast('请先选择小说项目');
        return;
      }
      localStorage.setItem(this.KEY, JSON.stringify(state.embeddingConfig));
      this.updateStatus('正在重建当前小说本地索引...');
      fetch(`${API_BASE}/qmd/rebuild`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ novel_path: state.currentNovel, prepare_hammercui_collection: false }),
      })
        .then(res => res.json().then(data => ({ ok: res.ok, data })))
        .then(({ ok, data }) => {
          if (!ok) throw new Error(data.detail || data.message || '重建失败');
          this.updateStatus(`本地索引已重建：${data.document_count || 0} 条文档。`);
          toast('✅ 本地向量索引已重建');
        })
        .catch(err => {
          this.updateStatus('索引重建失败：' + err.message);
          toast('❌ 索引重建失败');
        });
    },
  };

  const WorkspaceDock = {
    setMode(mode) {
      const app = $id('app');
      if (!app) return;
      app.classList.toggle('workspace-empty', mode === 'empty');
      app.classList.toggle('workspace-asset', mode === 'asset');
      app.classList.toggle('workspace-agent', mode === 'agent');
      document.body.dataset.workspaceDock = mode;
    },

    empty() {
      this.setMode('empty');
      $id('app')?.classList.remove('graph-focused');
    },

    asset() {
      if (!state.currentNovel) {
        this.empty();
        return false;
      }
      this.setMode('asset');
      return true;
    },

    agent() {
      this.setMode('agent');
      $id('app')?.classList.remove('graph-focused');
    },

    closeCurrent() {
      if (state.currentNovel) {
        Editor.showOverview();
      } else {
        this.empty();
      }
    },

    mountUtilityActions() {
      const moduleGrid = document.querySelector('.asset-module-grid');
      const editorTabs = document.querySelector('#panel-editor .editor-tabs');
      const editorActions = document.querySelector('#panel-editor .editor-actions');
      let moduleSlot = $id('workspace-module-actions');
      if (!moduleSlot && editorTabs && editorActions) {
        moduleSlot = document.createElement('div');
        moduleSlot.id = 'workspace-module-actions';
        moduleSlot.className = 'workspace-module-actions';
        moduleSlot.setAttribute('aria-label', '当前小说内容切换');
        editorTabs.insertBefore(moduleSlot, editorActions);
      }
      if (moduleGrid && moduleSlot && moduleGrid.parentElement !== moduleSlot) {
        moduleSlot.appendChild(moduleGrid);
      }
    },
  };

  // ────────────────────────────────
  // 2b. 下一章生成模块（Agent 生产线 + 人类确认）
  // ────────────────────────────────
  const Workflow = {
    _threadId: null,
    _pollTimer: null,
    _stopped: false,
    _lastStep: null,
    _interruptNode: null,

    STEP_LABEL: {
      director_init: 'Director 初始化',
      inspiration: 'Inspiration 灵感处理',
      explorer: 'Explorer 探索',
      director_eval_plot: '情节评估',
      writer: 'Writer 写作',
      polisher: 'Polisher 润色',
      director_final_review: 'Director 终审',
    },

    STAGE_AGENT_MAP: {
      director_init: 'director',
      inspiration: 'inspiration',
      explorer: 'explorer',
      director_eval_plot: 'director',
      writer: 'writer',
      polisher: 'polisher',
      director_final_review: 'director',
    },

    openModal() {
      $id('modal-workflow').classList.remove('hidden');
      $id('wf-chapter').focus();
      MaterialContextPreview.refresh('workflow');
    },

    closeModal() {
      $id('modal-workflow').classList.add('hidden');
    },

    async start() {
      if (!state.isModelReady) {
        toast('⚠️ 请先配置 AI 模型');
        $id('modal-config').classList.remove('hidden');
        return;
      }
      const chapter = parseInt($id('wf-chapter').value, 10) || 1;
      const context = $id('wf-context').value.trim();
      const threadId = $id('wf-thread').value.trim() || ('wf-' + uid());
      this._threadId = threadId;
      this._stopped = false;

      this.closeModal();
      WorkspaceDock.agent();
      $id('workflow-progress').classList.remove('hidden');
      this.updateStatus('正在启动下一章生成...');
      this.renderProgress('director_init');

      try {
        const preview = await MaterialContextPreview.ensure('workflow', { text: context, chapter }, true);
        if (!preview.confirmed) {
          this.updateStatus('已命中绑定素材，请确认后再次开始生成');
          $id('workflow-progress').classList.add('hidden');
          $id('modal-workflow').classList.remove('hidden');
          toast('已命中素材，可取消不需要的条目后再次启动');
          return;
        }
        const materialContext = preview.context;
        const workflowContext = appendMaterialContext(context, materialContext);
        const res = await fetch(`${API_BASE}/generate/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chapter_number: chapter,
            context: workflowContext,
            material_context: materialContext.items && materialContext.items.length ? materialContext : undefined,
            agent_skill_bindings: getAgentSkillBindingsPayload(),
            thread_id: threadId,
            novel_path: state.currentNovel || null,
            ...ModelConfig.getPayload(),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || '启动失败');
        this.updateStatus(`下一章生成已启动 · 运行编号 ${threadId}`);
        this.poll();
      } catch (e) {
        this.updateStatus('❌ 启动失败: ' + e.message);
        toast('❌ 下一章生成启动失败: ' + e.message);
      }
    },

    async startFromChat(text, materialContext = null) {
      const explicitChapter = String(text || '').match(/第\s*(\d{1,4})\s*[章节章回]/);
      const chapter = explicitChapter ? parseInt(explicitChapter[1], 10) : (parseInt($id('wf-chapter')?.value, 10) || 1);
      const threadId = 'wf-' + uid();
      this._threadId = threadId;
      this._stopped = false;
      WorkspaceDock.agent();
      $id('workflow-progress').classList.remove('hidden');
      this.updateStatus('已从对话转入 Agent 工作流...');
      this.renderProgress('director_init');
      AgentStagePanel.renderFromValues({
        agent_trace: [{
          time: new Date().toISOString().slice(0, 19),
          agent: 'director',
          stage: 'queued',
          status: 'running',
          title: '对话已转入下一章生成',
          detail: text,
        }],
      }, 'director_init');

      const workflowContext = appendMaterialContext(text, materialContext || { items: [], text: '' });
      const res = await fetch(`${API_BASE}/generate/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chapter_number: chapter,
          context: workflowContext,
          material_context: materialContext && materialContext.items && materialContext.items.length ? materialContext : undefined,
          agent_skill_bindings: getAgentSkillBindingsPayload(),
          thread_id: threadId,
          novel_path: state.currentNovel || null,
          ...ModelConfig.getPayload(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || '启动失败');
      this.updateStatus(`下一章生成已启动 · 运行编号 ${threadId}`);
      this.poll();
      return threadId;
    },

    stop() {
      this._stopped = true;
      if (this._pollTimer) clearTimeout(this._pollTimer);
      this.updateStatus('已停止');
      setTimeout(() => $id('workflow-progress').classList.add('hidden'), 1200);
    },

    async poll() {
      if (this._stopped || !this._threadId) return;
      try {
        const res = await fetch(`${API_BASE}/generate/status/${encodeURIComponent(this._threadId)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || '查询失败');

        const nextNodes = data.next_nodes || [];
        const values = data.values || {};

        if (data.status === 'failed') {
          const failedStage = AgentStagePanel.lastTraceStage(values) || 'inspiration';
          this.renderProgress(failedStage, values);
          AgentStagePanel.renderFromValues(values, failedStage, data.error || 'Agent 调用失败');
          this.updateStatus('❌ 工作流失败: ' + (data.error || '未知错误'));
          toast('❌ 工作流失败: ' + (data.error || '未知错误'), 6200);
          return;
        }

        if (data.is_finished && data.status !== 'running' && data.status !== 'paused') {
          this.updateStatus('✅ 下一章生成已完成');
          this.renderProgress('director_final_review', values, true);
          AgentStagePanel.renderFromValues(values, 'director_final_review');
          // 把结果写入会话并渲染
          this.showResult(values);
          return;
        }

        // 判断是否遇到人类中断：LangGraph 的 interrupt_before 会让 state.next 指向
        // 即将执行的中断节点（director_eval_plot / director_final_review），此时任务暂停
        // 等待 resume。注意 next_nodes 非空 ≠ 还在跑，命中 interrupt 节点 = 在等审批。
        const INTERRUPT_NODES = new Set(['director_eval_plot', 'director_final_review']);
        const atInterrupt = nextNodes.some(n => INTERRUPT_NODES.has(n));

        if (atInterrupt) {
          const activeStep = nextNodes.find(n => INTERRUPT_NODES.has(n));
          // 中断点的「上游」步骤已完成，高亮当前中断节点为 active
          this.renderProgress(activeStep, values);
          AgentStagePanel.renderFromValues(values, activeStep);
          this.updateStatus('⏸ 等待你确认或返工...');
          this.showHumanReview(values, activeStep);
          return;
        }

        // 正在运行：用 next_nodes[0] 推断当前步骤（中断点已在上面的分支提前返回）
        let currentStep = nextNodes[0];
        if (!currentStep && values) {
          if (values.polished_scene) currentStep = 'director_final_review';
          else if (values.draft_scene) currentStep = 'polisher';
          else if (values.selected_plot) currentStep = 'writer';
          else if (values.plot_proposals) currentStep = 'director_eval_plot';
          else if (values.inspiration_brief) currentStep = 'explorer';
          else if (values.task_card) currentStep = 'inspiration';
        }
        if (currentStep) this.renderProgress(currentStep, values);
        AgentStagePanel.renderFromValues(values, currentStep);

        this.updateStatus(`正在运行 · ${this.STEP_LABEL[currentStep] || currentStep}`);
        this._pollTimer = setTimeout(() => this.poll(), 1500);
      } catch (e) {
        this.updateStatus('❌ 查询失败: ' + e.message);
        toast('❌ 下一章生成状态查询失败: ' + e.message);
      }
    },

    renderProgress(activeStep, values = {}, allDone = false) {
      $$('.workflow-step').forEach(el => {
        const step = el.dataset.step;
        el.classList.remove('active', 'done');
        if (allDone || this._stepIsDone(step, activeStep, values)) {
          el.classList.add('done');
        } else if (step === activeStep) {
          el.classList.add('active');
        }
      });
    },

    _stepIsDone(step, activeStep, values) {
      const order = ['director_init', 'inspiration', 'explorer', 'director_eval_plot', 'writer', 'polisher', 'director_final_review'];
      const idx = order.indexOf(step);
      const activeIdx = order.indexOf(activeStep);
      if (idx === -1 || activeIdx === -1) return false;
      // 如果当前步骤已经过了这个步骤，标记完成
      if (idx < activeIdx) return true;
      // 根据 values 推断
      if (step === 'director_init' && values.task_card) return true;
      if (step === 'inspiration' && values.inspiration_brief) return true;
      if (step === 'explorer' && values.plot_proposals) return true;
      if (step === 'director_eval_plot' && values.selected_plot) return true;
      if (step === 'writer' && values.draft_scene) return true;
      if (step === 'polisher' && values.polished_scene) return true;
      if (step === 'director_final_review' && values.is_approved) return true;
      return false;
    },

    updateStatus(text) {
      $id('workflow-status').textContent = text;
    },

    showResult(values) {
      const s = Sessions.getCurrent() || Sessions.create('章节生成结果');
      const parts = [];
      if (values.task_card) parts.push('## Task Card\n' + JSON.stringify(values.task_card, null, 2));
      if (values.inspiration_brief) parts.push('## 灵感处理\n' + values.inspiration_brief);
      if (values.plot_proposals) parts.push('## 情节提案\n' + values.plot_proposals);
      if (values.selected_plot) parts.push('## 选定情节\n' + values.selected_plot);
      if (values.draft_scene) parts.push('## 草稿\n' + values.draft_scene);
      if (values.polished_scene) parts.push('## 成稿\n' + values.polished_scene);
      if (values.polisher_annotations?.length) parts.push('## 润色批注\n' + JSON.stringify(values.polisher_annotations, null, 2));
      if (values.artifact_paths) parts.push('## 产物路径\n' + JSON.stringify(values.artifact_paths, null, 2));
      const content = parts.join('\n\n---\n\n') || '下一章生成已完成，但没有输出内容。';
      s.messages.push({
        role: 'bot',
        content,
        time: new Date().toISOString(),
        _workflow: true,
        _workflowSections: {
          taskCard: values.task_card || null,
          inspirationBrief: values.inspiration_brief || null,
          plotProposals: values.plot_proposals || null,
          selectedPlot: values.selected_plot || null,
          draftScene: values.draft_scene || null,
        },
        _polishedScene: values.polished_scene || null,
        _annotations: values.polisher_annotations || null,
        _appliedAnnotations: [],
        _artifactPaths: values.artifact_paths || null,
        _chapterNumber: values.chapter_number || null,
      });
      Sessions.persist();
      Sessions.render();
      Chat.renderMessages();
      $id('workflow-progress').classList.add('hidden');
    },

    /** 将 polished_scene 写入当前小说的成稿目录 */
    async writeToFinal(chapterNumber) {
      if (!state.currentNovel) { toast('❌ 请先导入小说项目'); return; }
      const s = Sessions.getCurrent();
      const msg = s && s.messages.find(m => m._workflow && m._polishedScene);
      if (!msg || !msg._polishedScene) { toast('❌ 没有可写入的成稿内容'); return; }
      const chapter = chapterNumber || msg._chapterNumber || 1;
      const finalPath = msg._artifactPaths?.final || `${state.currentNovel}/章节正文/chapter_${chapter}.md`.replace(/\//g, '\\');
      try {
        if (msg._artifactPaths?.final) {
          toast(`✅ 成稿已自动落盘：chapter_${chapter}.md`);
          FileTree.load(dirnameFromPath(finalPath));
          Editor.openFile(finalPath, basenameFromPath(finalPath));
          return;
        }
        const res = await fetch('/api/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: finalPath, content: msg._polishedScene }),
        });
        const data = await res.json();
        if (data.ok) {
          toast(`✅ 已写入成稿：chapter_${chapter}.md`);
          FileTree.load(dirnameFromPath(finalPath));
          Editor.openFile(finalPath, basenameFromPath(finalPath));
        } else {
          toast('❌ 写入失败: ' + (data.error || '未知错误'));
        }
      } catch (e) {
        toast('❌ 写入失败: ' + e.message);
      }
    },

    rebuildWorkflowMessageContent(msg) {
      const sections = msg._workflowSections || {};
      const parts = [];
      if (sections.taskCard) parts.push('## Task Card\n' + JSON.stringify(sections.taskCard, null, 2));
      if (sections.inspirationBrief) parts.push('## 灵感处理\n' + sections.inspirationBrief);
      if (sections.plotProposals) parts.push('## 情节提案\n' + sections.plotProposals);
      if (sections.selectedPlot) parts.push('## 选定情节\n' + sections.selectedPlot);
      if (sections.draftScene) parts.push('## 草稿\n' + sections.draftScene);
      if (msg._polishedScene) parts.push('## 成稿\n' + msg._polishedScene);
      if (msg._annotations?.length) parts.push('## 润色批注\n' + JSON.stringify(msg._annotations, null, 2));
      if (msg._artifactPaths) parts.push('## 产物路径\n' + JSON.stringify(msg._artifactPaths, null, 2));
      msg.content = parts.join('\n\n---\n\n') || msg.content || '下一章生成已完成，但没有输出内容。';
    },

    applyAnnotation(messageIdx, annotationIdx) {
      const s = Sessions.getCurrent();
      const msg = s && s.messages[messageIdx];
      if (!msg || !msg._workflow) { toast('找不到这条章节生成结果'); return; }
      const ann = msg._annotations && msg._annotations[annotationIdx];
      if (!ann) { toast('找不到这条批注'); return; }
      const original = String(ann.original || ann.before || ann.source || '').trim();
      const suggestion = String(ann.suggestion || ann.replacement || ann.after || '').trim();
      if (!original || !suggestion) { toast('这条批注缺少可替换片段'); return; }
      const current = String(msg._polishedScene || '');
      if (!current.includes(original)) { toast('成稿里没找到原始片段，已跳过'); return; }
      msg._polishedScene = current.replace(original, suggestion);
      msg._appliedAnnotations = Array.from(new Set([...(msg._appliedAnnotations || []), annotationIdx]));
      this.rebuildWorkflowMessageContent(msg);
      s.updatedAt = new Date().toISOString();
      Sessions.persist();
      Sessions.render();
      Chat.renderMessages();
      toast('已应用这条批注，写入成稿前可继续检查');
    },

    showHumanReview(values, interruptNode) {
      // 记录当前中断点，submitReview 据此决定 next_node 的路由目标
      this._interruptNode = interruptNode || null;
      this._renderHumanReview(values);
    },

    _renderHumanReview(values) {
      const title = values.review_feedback ? '⏸ Director 要求修改' : '⏸ 阶段确认';
      $id('human-review-title').textContent = title;
      const contentEl = $id('human-review-content');
      const parts = [];
      if (values.plot_proposals) parts.push(`<h4>情节提案</h4><div class="review-field">${esc(values.plot_proposals)}</div>`);
      if (values.selected_plot) parts.push(`<h4>选定情节</h4><div class="review-field">${esc(values.selected_plot)}</div>`);
      if (values.draft_scene) parts.push(`<h4>草稿</h4><div class="review-field">${esc(values.draft_scene)}</div>`);
      if (values.polished_scene) parts.push(`<h4>润色成稿</h4><div class="review-field">${esc(values.polished_scene)}</div>`);
      if (values.review_feedback) parts.push(`<h4>Director 反馈</h4><div class="review-field">${esc(values.review_feedback)}</div>`);
      if (parts.length === 0) parts.push('<p>当前没有可展示的内容，请直接输入修改意见。</p>');
      contentEl.innerHTML = parts.join('');
      $id('human-review-feedback').value = values.review_feedback || '';
      $id('modal-human-review').classList.remove('hidden');
    },

    async submitReview(approved) {
      const feedback = $id('human-review-feedback').value.trim();
      $id('modal-human-review').classList.add('hidden');
      this.updateStatus(approved ? '✅ 已通过，继续下一步...' : '🔄 已驳回，返回修改...');

      // 根据当前中断点决定 next_node：通过/驳回指向不同的下游节点
      // - director_eval_plot: 通过→writer, 驳回→explorer（重写情节）
      // - director_final_review: 通过→END, 驳回→polisher（重新润色）
      const node = this._interruptNode;
      let nextNode;
      if (node === 'director_eval_plot') nextNode = approved ? 'writer' : 'explorer';
      else if (node === 'director_final_review') nextNode = approved ? 'END' : 'polisher';
      else nextNode = approved ? 'END' : 'explorer';

      try {
        const res = await fetch(`${API_BASE}/generate/resume/${encodeURIComponent(this._threadId)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_input: {
              human_decision: approved,
              is_approved: approved,
              next_node: nextNode,
              review_feedback: feedback || (approved ? 'Approved.' : 'Please revise.'),
            },
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || '恢复失败');
        this._interruptNode = null;
        this.poll();
      } catch (e) {
        this.updateStatus('❌ 恢复失败: ' + e.message);
        toast('❌ 继续生成失败: ' + e.message);
      }
    },

    isWaitingForReview() {
      return Boolean(this._threadId && this._interruptNode);
    },

    async approveFromStagePanel() {
      if (!this.isWaitingForReview()) return false;
      const noteEl = $id('agent-rework-note');
      const previousFeedback = $id('human-review-feedback')?.value || '';
      if (noteEl && noteEl.value.trim()) {
        $id('human-review-feedback').value = noteEl.value.trim();
        noteEl.value = '';
      }
      await this.submitReview(true);
      if ($id('human-review-feedback') && !$id('human-review-feedback').value && previousFeedback) {
        $id('human-review-feedback').value = previousFeedback;
      }
      return true;
    },

    async rejectFromStagePanel(feedback = '') {
      if (!this.isWaitingForReview()) return false;
      const reviewEl = $id('human-review-feedback');
      const previousFeedback = reviewEl?.value || '';
      if (reviewEl) {
        reviewEl.value = feedback || previousFeedback || '请按圈选意见返工。';
      }
      await this.submitReview(false);
      return true;
    },
  };

  const AgentStagePanel = {
    agents: {
      director: 'Director',
      inspiration: 'Inspiration',
      explorer: 'Explorer',
      writer: 'Writer',
      polisher: 'Polisher',
    },
    stageOrder: [
      { key: 'task_card', title: '总控分析', agent: 'director' },
      { key: 'inspiration_brief', title: '素材与灵感提炼', agent: 'inspiration' },
      { key: 'plot_proposals', title: '章纲候选与场景拆分', agent: 'explorer' },
      { key: 'selected_plot', title: '已确认章纲指令卡', agent: 'director' },
      { key: 'draft_scene', title: '正文草稿', agent: 'writer' },
      { key: 'polished_scene', title: '润色成稿', agent: 'polisher' },
    ],

    init() {
      this.renderEmpty();
    },

    renderEmpty() {
      const list = $id('agent-stage-list');
      if (!list) return;
      list.innerHTML = '<div class="agent-stage-empty"><strong>等待 Agent 输出</strong><span>生成下一章时，这里会依次显示章纲指令、文风调度、正文草稿和润色检查。</span></div>';
    },

    stringify(value) {
      if (value === null || value === undefined || value === '') return '';
      if (typeof value === 'string') return value;
      try { return JSON.stringify(value, null, 2); } catch { return String(value); }
    },

    guidanceCard() {
      return {
        key: 'writing_instruction_card',
        title: '章纲写作指令标准',
        agent: 'director',
        content: [
          '每个场景必须写清：剧情目标、写法类型、读者感受、信息点、禁用直白词、字数区间、结尾钩子。',
          '正文 Agent 不允许只复述章纲；不能直接使用“暧昧、紧张、悲伤、震撼”等目标感受词，必须用动作、停顿、环境、对白留白表现。',
          '文风调度采用“主文风稳定 + 场景局部技能切换”，避免每段随机换风格。'
        ].join('\n')
      };
    },

    lastTraceStage(values = {}) {
      const trace = Array.isArray(values.agent_trace) ? values.agent_trace : [];
      const last = [...trace].reverse().find(item => item && item.stage);
      return last?.stage || '';
    },

    traceCards(values = {}) {
      const trace = Array.isArray(values.agent_trace) ? values.agent_trace : [];
      if (!trace.length) return [];
      const lines = trace.map(item => {
        const status = item.status === 'error'
          ? '失败'
          : item.status === 'done'
            ? '完成'
            : item.status === 'paused'
              ? '待确认'
              : item.status === 'warning'
                ? '提醒'
                : '运行中';
        return [
          `[${item.time || ''}] ${status} · ${this.agents[item.agent] || item.agent || 'Agent'} · ${item.title || item.stage || ''}`,
          item.detail || '',
        ].filter(Boolean).join('\n');
      }).join('\n\n');
      const statuses = trace.map(item => item?.status).filter(Boolean);
      const lastStatus = statuses.includes('error')
        ? 'error'
        : statuses.includes('warning')
          ? 'warning'
          : (trace[trace.length - 1]?.status || '');
      return [{
        key: 'agent_trace',
        title: 'Agent 工作轨迹',
        agent: 'director',
        status: lastStatus,
        content: lines,
      }];
    },

    renderFromValues(values = {}, activeStep = '', errorText = '') {
      WorkspaceDock.agent();
      const list = $id('agent-stage-list');
      if (!list) return;
      const cards = [...this.traceCards(values), this.guidanceCard()];
      this.stageOrder.forEach(stage => {
        const content = this.stringify(values[stage.key]);
        if (content) cards.push({ ...stage, content });
      });
      if (errorText) {
        cards.push({
          key: 'agent_error',
          title: '失败原因',
          agent: values.agent_trace?.slice?.(-1)?.[0]?.agent || 'director',
          status: 'error',
          content: errorText,
        });
      }
      if (values.polisher_annotations?.length) {
        cards.push({
          key: 'polisher_annotations',
          title: '润色检查与禁止偷懒项',
          agent: 'polisher',
          content: this.stringify(values.polisher_annotations),
        });
      }
      list.innerHTML = cards.map(card => {
        const active = activeStep && Workflow.STAGE_AGENT_MAP[activeStep] === card.agent ? ' active' : '';
        const statusClass = card.status ? ` status-${esc(card.status)}` : '';
        return `<article class="agent-stage-card${active}${statusClass}" data-agent="${esc(card.agent)}" data-stage="${esc(card.key)}">
          <div class="agent-stage-card-head">
            <span>${esc(this.agents[card.agent] || card.agent)}</span>
            <strong>${esc(card.title)}</strong>
          </div>
          <pre class="agent-stage-content">${esc(card.content)}</pre>
        </article>`;
      }).join('');
    },

    selectedText() {
      const selection = window.getSelection();
      const text = selection ? String(selection.toString() || '').trim() : '';
      const node = selection && selection.anchorNode ? selection.anchorNode.parentElement : null;
      const card = node ? node.closest('.agent-stage-card') : null;
      return { text, agent: card?.dataset.agent || 'director', stage: card?.dataset.stage || '' };
    },

    sendRework() {
      const note = $id('agent-rework-note')?.value.trim() || '';
      const picked = this.selectedText();
      if (!note) { toast('先写修改意见'); return; }
      if (Workflow.isWaitingForReview()) {
        const quote = picked.text ? ('\n\n【圈选内容】\n' + picked.text) : '';
        Workflow.rejectFromStagePanel(`${note}${quote}`).then(ok => {
          if (ok) {
            $id('agent-rework-note').value = '';
            toast('已提交返工，返回对应 Agent');
          }
        }).catch(e => toast('❌ 返工失败: ' + e.message));
        return;
      }
      const agent = picked.agent || 'director';
      const quote = picked.text ? ('\n\n【圈选内容】\n' + picked.text) : '';
      const content = `请 ${this.agents[agent] || agent} 只针对当前阶段返工，先给临时结果，不要自动进入下一步。${quote}\n\n【我的修改意见】\n${note}`;
      if (!Sessions.getCurrent()) Sessions.create('Agent 返工');
      Sessions.addMessage('user', content, { _agentRework: true, _targetAgent: agent, _targetStage: picked.stage });
      $id('agent-rework-note').value = '';
      Chat.renderMessages();
      toast('已把修改意见送回对话，可继续让对应 Agent 处理');
    },

    async approveStage() {
      if (Workflow.isWaitingForReview()) {
        await Workflow.approveFromStagePanel();
        toast('已确认通过，继续下一步');
        return;
      }
      const picked = this.selectedText();
      const agent = picked.agent || 'director';
      Sessions.addMessage('user', `当前 ${this.agents[agent] || agent} 阶段已通过，可以继续下一步。`, { _agentApprove: true, _targetAgent: agent, _targetStage: picked.stage });
      Chat.renderMessages();
      toast('已记录本阶段通过');
    },

    close() {
      this.renderEmpty();
      if (state.currentNovel) {
        WorkspaceDock.asset();
        Editor.switchView(state.editorView === 'plot' ? 'plot' : 'outline');
      } else {
        WorkspaceDock.empty();
      }
    },
  };

  // ────────────────────────────────
  // 2c. QMD 记忆层编辑器
  // ────────────────────────────────
  const MemoryEditor = {
    _currentFile: null,
    _data: null,
    _rawMode: false,

    FILE_META: {
      'character_models.json': {
        title: '角色模型',
        summary: '从当前小说 角色档案/*.json 聚合',
        type: 'characters',
      },
      'timeline_summary.json': {
        title: '时间线摘要',
        summary: '从当前小说 作品设定/timeline_summary.json 加载',
        type: 'timeline',
      },
      'active_hooks.json': {
        title: '活跃伏笔',
        summary: '从当前小说 作品设定/active_hooks.json 加载',
        type: 'hooks',
      },
      'continuity_timeline.json': {
        title: '连续时间轴',
        summary: '记录章节时间、场景时间和事件顺序，供 Director 检查时间错乱。',
        type: 'continuityTimeline',
      },
      'continuity_locations.json': {
        title: '地点与物品',
        summary: '记录地点结构、教室座位、关键位置和物品位置。',
        type: 'continuityLocations',
      },
      'scene_state.json': {
        title: '当前场景状态',
        summary: '记录当前章节场景、时间、地点、人物站位和携带物。',
        type: 'sceneState',
      },
      'continuity_rules.json': {
        title: '连续性规则',
        summary: '写前/写后校验规则：时间、地点、站位、物品、角色已知信息。',
        type: 'continuityRules',
      },
    },

    FIELD_LABELS: {
      core_desire: '核心欲望',
      core_fear: '核心恐惧',
      bottom_line: '底线',
      speech_pattern: '说话习惯',
      stress_response: '压力反应',
      recent_memory: '近期记忆',
      hook_id: '编号',
      hook_type: '类型',
      description: '描述',
      status: '状态',
    },

    CHARACTER_FIELDS: ['core_desire', 'core_fear', 'bottom_line', 'speech_pattern', 'stress_response', 'recent_memory'],
    HOOK_FIELDS: ['hook_id', 'hook_type', 'description', 'status'],

    mountPanel() {
      const panel = $id('memory-panel');
      const body = $id('editor-body');
      if (panel && body && panel.parentElement !== body) {
        body.appendChild(panel);
      }
      if (panel) panel.classList.add('memory-workspace');
    },

    hideWorkspace() {
      const panel = $id('memory-panel');
      if (panel) panel.classList.add('hidden');
      $id('app')?.classList.remove('memory-focused');
    },

    switchTab(tabName, fileName) {
      this.mountPanel();
      $$('.left-tab').forEach(el => el.classList.toggle('active', el.dataset.leftTab === 'sessions'));
      const sessionList = $id('session-list-wrapper');
      if (sessionList) sessionList.classList.remove('hidden');
      const isMemory = tabName === 'memory';
      const panel = $id('memory-panel');
      if (panel) panel.classList.toggle('hidden', !isMemory);
      $id('app')?.classList.remove('memory-focused');
      if (isMemory) {
        if (!WorkspaceDock.asset()) return;
        const activeAssetMode = document.body.dataset.workspaceMode === 'relations' ? 'relations' : 'memory';
        $$('.asset-module-btn').forEach(tab => {
          tab.classList.toggle('active', tab.dataset.mode === activeAssetMode);
        });
        $id('app')?.classList.remove('graph-focused');
        Editor.hideAssetDirectory();
        $id('story-workbench')?.classList.add('hidden');
        $id('editor-placeholder')?.classList.add('hidden');
        $id('preview-content')?.classList.add('hidden');
        const name = $id('editor-filename');
        if (name) name.textContent = '世界记忆工作台';
        const info = $id('editor-info');
        if (info) info.textContent = state.currentNovel ? '当前小说结构化记忆' : '请选择或导入小说项目';
        this.loadFile(fileName || this._currentFile || 'character_models.json');
      }
    },

    showCharacterMemory() {
      $id('memory-form-container').classList.add('hidden');
      $id('memory-edit-textarea').classList.add('hidden');
      $id('memory-validation').classList.add('hidden');
      $id('memory-toggle-raw').classList.add('hidden');
      $id('memory-save-btn').classList.add('hidden');
      $id('character-panel').classList.remove('hidden');
      CharacterManager.load();
    },

    showJsonMemory() {
      $id('character-panel').classList.add('hidden');
      $id('memory-validation').classList.remove('hidden');
      $id('memory-toggle-raw').classList.remove('hidden');
      $id('memory-save-btn').classList.remove('hidden');
      $id('memory-form-container').classList.remove('hidden');
      $id('memory-edit-textarea').classList.add('hidden');
      $id('memory-toggle-raw').classList.remove('active');
    },

    async loadFile(fileName) {
      this._currentFile = fileName;
      this._rawMode = false;
      const meta = this.FILE_META[fileName] || { title: fileName, summary: '原始 JSON 记忆文件', type: 'raw' };
      $id('memory-edit-name').textContent = meta.title;
      $id('memory-schema-summary').textContent = meta.summary;
      $$('.memory-item').forEach(el => el.classList.toggle('active', el.dataset.file === fileName));
      if (fileName === 'character_models.json') {
        this.showCharacterMemory();
        return;
      }
      this.showJsonMemory();
      this.setStatus('正在读取记忆文件...', 'warn');
      try {
        const res = await fetch(`/api/memory?${memoryQuery(fileName)}`);
        const data = await res.json();
        if (data.ok) {
          $id('memory-edit-textarea').value = data.content || '{}';
          try {
            this._data = JSON.parse(data.content || '{}');
            this.renderStructured();
            this.setStatus('结构校验通过，可以直接编辑。', 'ok');
          } catch (e) {
            this._data = null;
            this.showRawMode();
            this.setStatus('JSON 格式错误，请在源码模式修复：' + e.message, 'error');
          }
        } else {
          this._data = null;
          $id('memory-edit-textarea').value = '';
          $id('memory-form-container').innerHTML = '<div class="memory-empty">读取失败</div>';
          toast('❌ 读取记忆文件失败: ' + (data.error || '未知错误'));
          this.setStatus(data.error || '读取失败', 'error');
        }
      } catch (e) {
        this._data = null;
        $id('memory-edit-textarea').value = '';
        $id('memory-form-container').innerHTML = '<div class="memory-empty">读取失败</div>';
        toast('❌ 读取记忆文件失败: ' + e.message);
        this.setStatus('读取失败：' + e.message, 'error');
      }
    },

    async save() {
      if (!this._currentFile) { toast('⚠️ 请先选择要编辑的记忆文件'); return; }
      const content = this.prepareContentForSave();
      if (!content) return;
      try {
        const res = await fetch('/api/memory', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file: this._currentFile, content, novelPath: state.currentNovel || null }),
        });
        const data = await res.json();
        if (data.ok) {
          toast('✅ 记忆文件已保存');
        } else {
          toast('❌ 保存失败: ' + (data.error || '未知错误'));
        }
      } catch (e) {
        toast('❌ 保存失败: ' + e.message);
      }
    },

    prepareContentForSave() {
      if (this._rawMode) {
        const raw = $id('memory-edit-textarea').value;
        try {
          this._data = JSON.parse(raw);
          return JSON.stringify(this._data, null, 2);
        } catch (e) {
          this.setStatus('JSON 格式错误：' + e.message, 'error');
          toast('❌ JSON 格式错误: ' + e.message);
          return null;
        }
      }

      const data = this.collectFromForm();
      if (!data) return null;
      this._data = data;
      const content = JSON.stringify(data, null, 2);
      $id('memory-edit-textarea').value = content;
      return content;
    },

    toggleRawMode() {
      if (this._rawMode) {
        const raw = $id('memory-edit-textarea').value;
        try {
          this._data = JSON.parse(raw || '{}');
        } catch (e) {
          this.setStatus('JSON 格式错误，无法切回表单：' + e.message, 'error');
          return;
        }
        this._rawMode = false;
        $id('memory-toggle-raw').classList.remove('active');
        $id('memory-edit-textarea').classList.add('hidden');
        $id('memory-form-container').classList.remove('hidden');
        this.renderStructured();
        this.setStatus('已切回结构化编辑。', 'ok');
      } else {
        const content = this.prepareContentForSave();
        if (!content) return;
        this.showRawMode();
        this.setStatus('JSON 源码模式：适合处理特殊字段。', 'warn');
      }
    },

    showRawMode() {
      this._rawMode = true;
      $id('memory-toggle-raw').classList.add('active');
      $id('memory-form-container').classList.add('hidden');
      $id('memory-edit-textarea').classList.remove('hidden');
    },

    renderStructured() {
      const meta = this.FILE_META[this._currentFile] || { type: 'raw' };
      const box = $id('memory-form-container');
      if (!this._data || typeof this._data !== 'object') {
        box.innerHTML = '<div class="memory-empty">当前 JSON 不是对象，建议切到源码模式编辑。</div>';
        return;
      }

      if (meta.type === 'characters') box.innerHTML = this.renderCharacters(this._data);
      else if (meta.type === 'timeline') box.innerHTML = this.renderTimeline(this._data);
      else if (meta.type === 'hooks') box.innerHTML = this.renderHooks(this._data);
      else if (meta.type === 'continuityTimeline') box.innerHTML = this.renderContinuityTimeline(this._data);
      else if (meta.type === 'continuityLocations') box.innerHTML = this.renderContinuityLocations(this._data);
      else if (meta.type === 'sceneState') box.innerHTML = this.renderSceneState(this._data);
      else if (meta.type === 'continuityRules') box.innerHTML = this.renderContinuityRules(this._data);
      else box.innerHTML = '<div class="memory-empty">该文件暂未定义结构化模板，请使用 JSON 模式。</div>';

      this.bindFormEvents();
      this.syncRawFromForm(false);
    },

    renderCharacters(data) {
      const entries = Object.entries(data || {});
      const cards = entries.map(([name, fields]) => this.renderObjectCard({
        cardType: 'character',
        title: name,
        name,
        fields: fields && typeof fields === 'object' ? fields : {},
        preferredKeys: this.CHARACTER_FIELDS,
      })).join('');
      return `
        <div class="memory-section">
          ${cards || '<div class="memory-empty">还没有角色模型。</div>'}
          <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-character">+ 添加角色</button></div>
        </div>
      `;
    },

    renderHooks(data) {
      const root = data && typeof data === 'object' ? data : {};
      const hooks = Array.isArray(root.active_hooks) ? root.active_hooks : [];
      const cards = hooks.map((hook, index) => this.renderObjectCard({
        cardType: 'hook',
        title: hook?.hook_id || `伏笔 ${index + 1}`,
        fields: hook && typeof hook === 'object' ? hook : {},
        preferredKeys: this.HOOK_FIELDS,
      })).join('');
      return `
        <div class="memory-section">
          ${cards || '<div class="memory-empty">还没有活跃伏笔。</div>'}
          <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-hook">+ 添加伏笔</button></div>
        </div>
      `;
    },

    renderTimeline(data) {
      const recent = Array.isArray(data.recent_chapters) ? data.recent_chapters : [];
      const rules = Array.isArray(data.world_rules) ? data.world_rules : [];
      const recentHtml = recent.map((item, index) => `
        <div class="memory-item-block" data-card-type="recent" data-recent-index="${index}">
          <div class="memory-card-head">
            <div class="memory-card-title">近期章节</div>
            <button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button>
          </div>
          <div class="memory-grid">
            <div class="memory-field">
              <label>章节号</label>
              <input data-recent-chapter type="number" value="${esc(item?.chapter ?? '')}" />
            </div>
            <div class="memory-field full">
              <label>摘要</label>
              <textarea data-recent-summary>${esc(item?.summary || '')}</textarea>
            </div>
          </div>
        </div>
      `).join('');
      const rulesHtml = rules.map(rule => this.renderSimpleRow(rule, '世界规则')).join('');
      return `
        <div class="memory-section">
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">当前阶段</div></div>
            <div class="memory-field full">
              <label>阶段名称</label>
              <input data-timeline-phase value="${esc(data.current_phase || '')}" placeholder="例如：第一阶段：初入天机阁" />
            </div>
          </div>

          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">近期章节</div></div>
            <div class="memory-list-editor" data-recent-list>${recentHtml || '<div class="memory-empty">暂无近期章节摘要。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-recent">+ 添加章节摘要</button></div>
          </div>

          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">世界规则</div></div>
            <div class="memory-list-editor" data-rule-list>${rulesHtml || '<div class="memory-empty">暂无世界规则。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-rule">+ 添加规则</button></div>
          </div>
        </div>
      `;
    },



    renderContinuityTimeline(data) {
      const root = data && typeof data === 'object' ? data : {};
      const chapters = Array.isArray(root.chapters) ? root.chapters : [];
      const events = Array.isArray(root.events) ? root.events : [];
      const chapterHtml = chapters.map((item, index) => `
        <div class="memory-item-block" data-card-type="continuity-chapter" data-index="${index}">
          <div class="memory-card-head"><div class="memory-card-title">章节时间</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div>
          <div class="memory-grid">
            <div class="memory-field"><label>章节</label><input data-cont-chapter type="number" value="${esc(item?.chapter ?? '')}" /></div>
            <div class="memory-field"><label>时间</label><input data-cont-time value="${esc(item?.time || '')}" placeholder="例如：周一早自习 / 子时三刻" /></div>
            <div class="memory-field"><label>地点</label><input data-cont-location value="${esc(item?.location || '')}" /></div>
            <div class="memory-field full"><label>摘要</label><textarea data-cont-summary>${esc(item?.summary || '')}</textarea></div>
          </div>
        </div>
      `).join('');
      const eventHtml = events.map((item, index) => `
        <div class="memory-item-block" data-card-type="continuity-event" data-index="${index}">
          <div class="memory-card-head"><div class="memory-card-title">关键事件</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div>
          <div class="memory-grid">
            <div class="memory-field"><label>章节</label><input data-event-chapter type="number" value="${esc(item?.chapter ?? '')}" /></div>
            <div class="memory-field"><label>场景</label><input data-event-scene value="${esc(item?.scene || '')}" /></div>
            <div class="memory-field"><label>时间</label><input data-event-time value="${esc(item?.time || '')}" /></div>
            <div class="memory-field"><label>地点</label><input data-event-location value="${esc(item?.location || '')}" /></div>
            <div class="memory-field full"><label>事件</label><textarea data-event-summary>${esc(item?.summary || item?.event || '')}</textarea></div>
          </div>
        </div>
      `).join('');
      return `
        <div class="memory-section">
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">当前时间锚点</div></div>
            <div class="memory-grid">
              <div class="memory-field full"><label>当前时间</label><input data-cont-current-time value="${esc(root.current_time || '')}" placeholder="当前小说最新时间点" /></div>
            </div>
          </div>
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">章节时间线</div></div>
            <div class="memory-list-editor" data-cont-chapter-list>${chapterHtml || '<div class="memory-empty">暂无章节时间记录。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-cont-chapter">+ 添加章节时间</button></div>
          </div>
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">关键事件顺序</div></div>
            <div class="memory-list-editor" data-cont-event-list>${eventHtml || '<div class="memory-empty">暂无事件记录。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-cont-event">+ 添加事件</button></div>
          </div>
        </div>
      `;
    },

    renderContinuityLocations(data) {
      const root = data && typeof data === 'object' ? data : {};
      const locations = Array.isArray(root.locations) ? root.locations : [];
      const keyItems = Array.isArray(root.key_items) ? root.key_items : [];
      const locHtml = locations.map((item, index) => `
        <div class="memory-item-block" data-card-type="location" data-index="${index}">
          <div class="memory-card-head"><div class="memory-card-title">地点</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div>
          <div class="memory-grid">
            <div class="memory-field"><label>名称</label><input data-location-name value="${esc(item?.name || '')}" /></div>
            <div class="memory-field"><label>父级/区域</label><input data-location-parent value="${esc(item?.parent || '')}" /></div>
            <div class="memory-field full"><label>空间布局/座位/关键方位</label><textarea data-location-layout>${esc(item?.layout || '')}</textarea></div>
            <div class="memory-field full"><label>备注</label><textarea data-location-notes>${esc(item?.notes || '')}</textarea></div>
          </div>
        </div>
      `).join('');
      const itemHtml = keyItems.map((item, index) => `
        <div class="memory-item-block" data-card-type="key-item" data-index="${index}">
          <div class="memory-card-head"><div class="memory-card-title">关键物品</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div>
          <div class="memory-grid">
            <div class="memory-field"><label>物品</label><input data-item-name value="${esc(item?.name || '')}" /></div>
            <div class="memory-field"><label>当前位置</label><input data-item-location value="${esc(item?.location || '')}" /></div>
            <div class="memory-field"><label>持有人</label><input data-item-holder value="${esc(item?.holder || '')}" /></div>
            <div class="memory-field"><label>最近更新章节</label><input data-item-chapter type="number" value="${esc(item?.chapter ?? '')}" /></div>
            <div class="memory-field full"><label>备注</label><textarea data-item-notes>${esc(item?.notes || '')}</textarea></div>
          </div>
        </div>
      `).join('');
      return `
        <div class="memory-section">
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">地点结构</div></div>
            <div class="memory-list-editor" data-location-list>${locHtml || '<div class="memory-empty">暂无地点结构。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-location">+ 添加地点</button></div>
          </div>
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">关键物品位置</div></div>
            <div class="memory-list-editor" data-key-item-list>${itemHtml || '<div class="memory-empty">暂无关键物品。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-key-item">+ 添加物品</button></div>
          </div>
        </div>
      `;
    },

    renderSceneState(data) {
      const root = data && typeof data === 'object' ? data : {};
      const participants = Array.isArray(root.participants) ? root.participants : [];
      const keyItems = Array.isArray(root.key_items) ? root.key_items : [];
      const participantHtml = participants.map(name => this.renderSimpleRow(name, '人物名')).join('');
      const positionHtml = Object.entries(root.positions || {}).map(([name, position]) => `
        <div class="memory-row" data-position-row>
          <input data-position-name value="${esc(name)}" placeholder="人物" />
          <textarea data-position-value placeholder="站位/座位/关键位置">${esc(position || '')}</textarea>
          <button type="button" class="btn-icon" data-memory-action="remove-row" title="删除">×</button>
        </div>
      `).join('');
      const itemHtml = keyItems.map(item => this.renderSimpleRow(typeof item === 'string' ? item : JSON.stringify(item), '关键物品/位置')).join('');
      return `
        <div class="memory-section">
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">当前场景</div></div>
            <div class="memory-grid">
              <div class="memory-field"><label>当前章节</label><input data-scene-chapter type="number" value="${esc(root.current_chapter ?? '')}" /></div>
              <div class="memory-field"><label>场景名</label><input data-scene-name value="${esc(root.current_scene || '')}" /></div>
              <div class="memory-field"><label>场景时间</label><input data-scene-time value="${esc(root.current_time || '')}" /></div>
              <div class="memory-field"><label>场景地点</label><input data-scene-location value="${esc(root.current_location || '')}" /></div>
              <div class="memory-field full"><label>场景摘要</label><textarea data-scene-summary>${esc(root.summary || '')}</textarea></div>
            </div>
          </div>
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">出场人物</div></div>
            <div class="memory-list-editor" data-participant-list>${participantHtml || '<div class="memory-empty">暂无出场人物。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-participant">+ 添加人物</button></div>
          </div>
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">站位/座位/关键位置</div></div>
            <div class="memory-list-editor" data-position-list>${positionHtml || '<div class="memory-empty">暂无站位记录。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-position">+ 添加站位</button></div>
          </div>
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">场景关键物品</div></div>
            <div class="memory-list-editor" data-scene-item-list>${itemHtml || '<div class="memory-empty">暂无场景物品。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-scene-item">+ 添加物品</button></div>
          </div>
        </div>
      `;
    },

    renderContinuityRules(data) {
      const root = data && typeof data === 'object' ? data : {};
      const rules = Array.isArray(root.rules) ? root.rules : [];
      const checks = Array.isArray(root.checks) ? root.checks : [];
      return `
        <div class="memory-section">
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">写作硬规则</div></div>
            <div class="memory-list-editor" data-cont-rule-list>${rules.map(rule => this.renderSimpleRow(rule, '连续性规则')).join('') || '<div class="memory-empty">暂无规则。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-cont-rule">+ 添加规则</button></div>
          </div>
          <div class="memory-card">
            <div class="memory-card-head"><div class="memory-card-title">检查项</div></div>
            <div class="memory-list-editor" data-cont-check-list>${checks.map(check => this.renderSimpleRow(check, '检查项')).join('') || '<div class="memory-empty">暂无检查项。</div>'}</div>
            <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-cont-check">+ 添加检查项</button></div>
          </div>
        </div>
      `;
    },


    renderObjectCard({ cardType, title, name = '', fields = {}, preferredKeys = [] }) {
      const rows = this.renderFieldRows(fields, preferredKeys);
      const nameInput = cardType === 'character'
        ? `<div class="memory-field full"><label>角色名</label><input data-item-name value="${esc(name)}" placeholder="角色名" /></div>`
        : '';
      return `
        <div class="memory-card" data-card-type="${esc(cardType)}">
          <div class="memory-card-head">
            <div class="memory-card-title">${esc(title || '未命名')}</div>
            <button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button>
          </div>
          <div class="memory-grid">
            ${nameInput}
            <div class="memory-field full">
              <label>字段</label>
              <div class="memory-list-editor" data-field-list>${rows}</div>
            </div>
          </div>
          <div class="memory-add-bar"><button type="button" class="btn-sm" data-memory-action="add-field">+ 添加字段</button></div>
        </div>
      `;
    },

    renderFieldRows(fields, preferredKeys = []) {
      const ordered = [];
      const seen = new Set();
      for (const key of preferredKeys) {
        ordered.push([key, fields?.[key] ?? '']);
        seen.add(key);
      }
      for (const [key, value] of Object.entries(fields || {})) {
        if (!seen.has(key)) ordered.push([key, value]);
      }
      return ordered.map(([key, value]) => this.renderFieldRow(key, value)).join('');
    },

    renderFieldRow(key = '', value = '') {
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      return `
        <div class="memory-row" data-field-row>
          <input data-field-key value="${esc(key)}" placeholder="字段名" title="${esc(this.FIELD_LABELS[key] || key || '字段名')}" />
          <textarea data-field-value placeholder="字段内容">${esc(text || '')}</textarea>
          <button type="button" class="btn-icon" data-memory-action="remove-row" title="删除字段">×</button>
        </div>
      `;
    },

    renderSimpleRow(value = '', placeholder = '') {
      return `
        <div class="memory-row" data-simple-row>
          <textarea data-simple-value placeholder="${esc(placeholder)}">${esc(value || '')}</textarea>
          <button type="button" class="btn-icon" data-memory-action="remove-row" title="删除">×</button>
        </div>
      `;
    },

    bindFormEvents() {
      const box = $id('memory-form-container');
      box.oninput = (e) => {
        if (e.target.matches('input, textarea, select')) this.syncRawFromForm(false);
      };
      box.onclick = (e) => {
        const btn = e.target.closest('[data-memory-action]');
        if (!btn) return;
        this.handleAction(btn);
      };
    },

    handleAction(btn) {
      const action = btn.dataset.memoryAction;
      if (action === 'remove-row') {
        btn.closest('[data-field-row], [data-simple-row]')?.remove();
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'remove-card') {
        btn.closest('[data-card-type]')?.remove();
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-field') {
        const list = btn.closest('.memory-card')?.querySelector('[data-field-list]');
        list?.insertAdjacentHTML('beforeend', this.renderFieldRow('', ''));
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-character') {
        const data = this.collectFromForm({ silent: true }) || {};
        data[this.uniqueName(data, '新角色')] = this.blankCharacter();
        this._data = data;
        this.renderStructured();
        return;
      }
      if (action === 'add-hook') {
        const data = this.collectFromForm({ silent: true }) || { active_hooks: [] };
        const hooks = Array.isArray(data.active_hooks) ? data.active_hooks : [];
        hooks.push({ hook_id: `H-${String(hooks.length + 1).padStart(3, '0')}`, hook_type: '伏笔', description: '', status: 'unresolved' });
        data.active_hooks = hooks;
        this._data = data;
        this.renderStructured();
        return;
      }
      if (action === 'add-recent') {
        const list = btn.closest('.memory-card')?.querySelector('[data-recent-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', `
          <div class="memory-item-block" data-card-type="recent">
            <div class="memory-card-head">
              <div class="memory-card-title">近期章节</div>
              <button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button>
            </div>
            <div class="memory-grid">
              <div class="memory-field"><label>章节号</label><input data-recent-chapter type="number" value="" /></div>
              <div class="memory-field full"><label>摘要</label><textarea data-recent-summary></textarea></div>
            </div>
          </div>
        `);
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-rule') {
        const list = btn.closest('.memory-card')?.querySelector('[data-rule-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', this.renderSimpleRow('', '世界规则'));
        this.syncRawFromForm(false);
        return;
      }

      if (action === 'add-cont-chapter') {
        const list = btn.closest('.memory-card')?.querySelector('[data-cont-chapter-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', '<div class="memory-item-block" data-card-type="continuity-chapter"><div class="memory-card-head"><div class="memory-card-title">章节时间</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div><div class="memory-grid"><div class="memory-field"><label>章节</label><input data-cont-chapter type="number" value="" /></div><div class="memory-field"><label>时间</label><input data-cont-time value="" /></div><div class="memory-field"><label>地点</label><input data-cont-location value="" /></div><div class="memory-field full"><label>摘要</label><textarea data-cont-summary></textarea></div></div></div>');
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-cont-event') {
        const list = btn.closest('.memory-card')?.querySelector('[data-cont-event-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', '<div class="memory-item-block" data-card-type="continuity-event"><div class="memory-card-head"><div class="memory-card-title">关键事件</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div><div class="memory-grid"><div class="memory-field"><label>章节</label><input data-event-chapter type="number" value="" /></div><div class="memory-field"><label>场景</label><input data-event-scene value="" /></div><div class="memory-field"><label>时间</label><input data-event-time value="" /></div><div class="memory-field"><label>地点</label><input data-event-location value="" /></div><div class="memory-field full"><label>事件</label><textarea data-event-summary></textarea></div></div></div>');
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-location') {
        const list = btn.closest('.memory-card')?.querySelector('[data-location-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', '<div class="memory-item-block" data-card-type="location"><div class="memory-card-head"><div class="memory-card-title">地点</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div><div class="memory-grid"><div class="memory-field"><label>名称</label><input data-location-name value="" /></div><div class="memory-field"><label>父级/区域</label><input data-location-parent value="" /></div><div class="memory-field full"><label>空间布局/座位/关键方位</label><textarea data-location-layout></textarea></div><div class="memory-field full"><label>备注</label><textarea data-location-notes></textarea></div></div></div>');
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-key-item') {
        const list = btn.closest('.memory-card')?.querySelector('[data-key-item-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', '<div class="memory-item-block" data-card-type="key-item"><div class="memory-card-head"><div class="memory-card-title">关键物品</div><button type="button" class="btn-icon" data-memory-action="remove-card" title="删除">×</button></div><div class="memory-grid"><div class="memory-field"><label>物品</label><input data-item-name value="" /></div><div class="memory-field"><label>当前位置</label><input data-item-location value="" /></div><div class="memory-field"><label>持有人</label><input data-item-holder value="" /></div><div class="memory-field"><label>最近更新章节</label><input data-item-chapter type="number" value="" /></div><div class="memory-field full"><label>备注</label><textarea data-item-notes></textarea></div></div></div>');
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-participant') {
        const list = btn.closest('.memory-card')?.querySelector('[data-participant-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', this.renderSimpleRow('', '人物名'));
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-position') {
        const list = btn.closest('.memory-card')?.querySelector('[data-position-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', '<div class="memory-row" data-position-row><input data-position-name value="" placeholder="人物" /><textarea data-position-value placeholder="站位/座位/关键位置"></textarea><button type="button" class="btn-icon" data-memory-action="remove-row" title="删除">×</button></div>');
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-scene-item') {
        const list = btn.closest('.memory-card')?.querySelector('[data-scene-item-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', this.renderSimpleRow('', '关键物品/位置'));
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-cont-rule') {
        const list = btn.closest('.memory-card')?.querySelector('[data-cont-rule-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', this.renderSimpleRow('', '连续性规则'));
        this.syncRawFromForm(false);
        return;
      }
      if (action === 'add-cont-check') {
        const list = btn.closest('.memory-card')?.querySelector('[data-cont-check-list]');
        list?.querySelector('.memory-empty')?.remove();
        list?.insertAdjacentHTML('beforeend', this.renderSimpleRow('', '检查项'));
        this.syncRawFromForm(false);
        return;
      }
    },

    collectFromForm(options = {}) {
      const silent = !!options.silent;
      const meta = this.FILE_META[this._currentFile] || { type: 'raw' };
      const errors = [];
      let data = null;
      if (meta.type === 'characters') data = this.collectCharacters(errors);
      else if (meta.type === 'hooks') data = this.collectHooks(errors);
      else if (meta.type === 'timeline') data = this.collectTimeline(errors);
      else if (meta.type === 'continuityTimeline') data = this.collectContinuityTimeline(errors);
      else if (meta.type === 'continuityLocations') data = this.collectContinuityLocations(errors);
      else if (meta.type === 'sceneState') data = this.collectSceneState(errors);
      else if (meta.type === 'continuityRules') data = this.collectContinuityRules(errors);
      else {
        try { data = JSON.parse($id('memory-edit-textarea').value || '{}'); }
        catch (e) { errors.push('JSON 格式错误：' + e.message); }
      }
      if (errors.length) {
        if (!silent) {
          this.setStatus(errors[0], 'error');
          toast('❌ ' + errors[0]);
        }
        return null;
      }
      if (!silent) this.setStatus('结构校验通过，可以保存。', 'ok');
      return data;
    },

    collectCharacters(errors) {
      const result = {};
      $$('#memory-form-container [data-card-type="character"]').forEach((card, index) => {
        const name = card.querySelector('[data-item-name]')?.value.trim();
        if (!name) {
          errors.push(`第 ${index + 1} 个角色缺少角色名`);
          return;
        }
        if (Object.prototype.hasOwnProperty.call(result, name)) {
          errors.push(`角色名重复：${name}`);
          return;
        }
        result[name] = this.collectFieldRows(card, errors);
      });
      return result;
    },

    collectHooks(errors) {
      const root = this.copyRootExtras(['active_hooks']);
      root.active_hooks = [];
      $$('#memory-form-container [data-card-type="hook"]').forEach((card) => {
        root.active_hooks.push(this.collectFieldRows(card, errors));
      });
      return root;
    },

    collectTimeline(errors) {
      const root = this.copyRootExtras(['recent_chapters', 'current_phase', 'world_rules']);
      root.current_phase = $id('memory-form-container').querySelector('[data-timeline-phase]')?.value.trim() || '';
      root.recent_chapters = [];
      $$('#memory-form-container [data-card-type="recent"]').forEach((card, index) => {
        const rawChapter = card.querySelector('[data-recent-chapter]')?.value;
        const chapter = rawChapter === '' ? '' : Number(rawChapter);
        if (rawChapter !== '' && !Number.isFinite(chapter)) errors.push(`第 ${index + 1} 条章节号不是数字`);
        const previous = Array.isArray(this._data?.recent_chapters) ? (this._data.recent_chapters[index] || {}) : {};
        const item = { ...previous, chapter, summary: card.querySelector('[data-recent-summary]')?.value.trim() || '' };
        root.recent_chapters.push(item);
      });
      root.world_rules = Array.from($$('#memory-form-container [data-simple-row] [data-simple-value]'))
        .map(el => el.value.trim())
        .filter(Boolean);
      return root;
    },



    collectContinuityTimeline(errors) {
      const root = this.copyRootExtras(['schema_version', 'current_time', 'chapters', 'events']);
      root.schema_version = Number(this._data?.schema_version) || 1;
      root.current_time = $id('memory-form-container').querySelector('[data-cont-current-time]')?.value.trim() || '';
      root.chapters = [];
      $$('#memory-form-container [data-card-type="continuity-chapter"]').forEach((card, index) => {
        const rawChapter = card.querySelector('[data-cont-chapter]')?.value;
        const chapter = rawChapter === '' ? '' : Number(rawChapter);
        if (rawChapter !== '' && !Number.isFinite(chapter)) errors.push(`第 ${index + 1} 条章节时间的章节号不是数字`);
        root.chapters.push({
          chapter,
          time: card.querySelector('[data-cont-time]')?.value.trim() || '',
          location: card.querySelector('[data-cont-location]')?.value.trim() || '',
          summary: card.querySelector('[data-cont-summary]')?.value.trim() || '',
        });
      });
      root.events = [];
      $$('#memory-form-container [data-card-type="continuity-event"]').forEach((card, index) => {
        const rawChapter = card.querySelector('[data-event-chapter]')?.value;
        const chapter = rawChapter === '' ? '' : Number(rawChapter);
        if (rawChapter !== '' && !Number.isFinite(chapter)) errors.push(`第 ${index + 1} 条事件的章节号不是数字`);
        root.events.push({
          chapter,
          scene: card.querySelector('[data-event-scene]')?.value.trim() || '',
          time: card.querySelector('[data-event-time]')?.value.trim() || '',
          location: card.querySelector('[data-event-location]')?.value.trim() || '',
          summary: card.querySelector('[data-event-summary]')?.value.trim() || '',
        });
      });
      return root;
    },

    collectContinuityLocations(errors) {
      const root = this.copyRootExtras(['schema_version', 'locations', 'key_items']);
      root.schema_version = Number(this._data?.schema_version) || 1;
      root.locations = [];
      $$('#memory-form-container [data-card-type="location"]').forEach((card, index) => {
        const name = card.querySelector('[data-location-name]')?.value.trim() || '';
        if (!name) errors.push(`第 ${index + 1} 个地点缺少名称`);
        root.locations.push({
          name,
          parent: card.querySelector('[data-location-parent]')?.value.trim() || '',
          layout: card.querySelector('[data-location-layout]')?.value.trim() || '',
          notes: card.querySelector('[data-location-notes]')?.value.trim() || '',
        });
      });
      root.key_items = [];
      $$('#memory-form-container [data-card-type="key-item"]').forEach((card, index) => {
        const rawChapter = card.querySelector('[data-item-chapter]')?.value;
        const chapter = rawChapter === '' ? '' : Number(rawChapter);
        if (rawChapter !== '' && !Number.isFinite(chapter)) errors.push(`第 ${index + 1} 个物品的章节号不是数字`);
        root.key_items.push({
          name: card.querySelector('[data-item-name]')?.value.trim() || '',
          location: card.querySelector('[data-item-location]')?.value.trim() || '',
          holder: card.querySelector('[data-item-holder]')?.value.trim() || '',
          chapter,
          notes: card.querySelector('[data-item-notes]')?.value.trim() || '',
        });
      });
      return root;
    },

    collectSceneState(errors) {
      const root = this.copyRootExtras(['schema_version', 'current_chapter', 'current_scene', 'current_time', 'current_location', 'summary', 'participants', 'positions', 'key_items', 'last_updated']);
      root.schema_version = Number(this._data?.schema_version) || 1;
      const rawChapter = $id('memory-form-container').querySelector('[data-scene-chapter]')?.value;
      root.current_chapter = rawChapter === '' ? 0 : Number(rawChapter) || 0;
      root.current_scene = $id('memory-form-container').querySelector('[data-scene-name]')?.value.trim() || '';
      root.current_time = $id('memory-form-container').querySelector('[data-scene-time]')?.value.trim() || '';
      root.current_location = $id('memory-form-container').querySelector('[data-scene-location]')?.value.trim() || '';
      root.summary = $id('memory-form-container').querySelector('[data-scene-summary]')?.value.trim() || '';
      root.participants = Array.from($$('#memory-form-container [data-participant-list] [data-simple-value]')).map(el => el.value.trim()).filter(Boolean);
      root.positions = {};
      $$('#memory-form-container [data-position-row]').forEach(row => {
        const name = row.querySelector('[data-position-name]')?.value.trim();
        const value = row.querySelector('[data-position-value]')?.value.trim();
        if (name && value) root.positions[name] = value;
      });
      root.key_items = Array.from($$('#memory-form-container [data-scene-item-list] [data-simple-value]')).map(el => el.value.trim()).filter(Boolean);
      root.last_updated = this._data?.last_updated || '';
      return root;
    },

    collectContinuityRules(errors) {
      const root = this.copyRootExtras(['schema_version', 'rules', 'checks']);
      root.schema_version = Number(this._data?.schema_version) || 1;
      root.rules = Array.from($$('#memory-form-container [data-cont-rule-list] [data-simple-value]')).map(el => el.value.trim()).filter(Boolean);
      root.checks = Array.from($$('#memory-form-container [data-cont-check-list] [data-simple-value]')).map(el => el.value.trim()).filter(Boolean);
      return root;
    },


    collectFieldRows(scope, errors) {
      const obj = {};
      scope.querySelectorAll('[data-field-row]').forEach((row) => {
        const key = row.querySelector('[data-field-key]')?.value.trim();
        const value = row.querySelector('[data-field-value]')?.value ?? '';
        if (!key && value.trim()) {
          errors.push('存在未命名字段');
          return;
        }
        if (key) obj[key] = value;
      });
      return obj;
    },

    syncRawFromForm(showStatus = true) {
      if (this._rawMode) return;
      const data = this.collectFromForm({ silent: true });
      if (!data) {
        this.setStatus('结构存在问题，保存前需要修正。', 'error');
        return;
      }
      this._data = data;
      $id('memory-edit-textarea').value = JSON.stringify(data, null, 2);
      if (showStatus) this.setStatus('结构校验通过，可以保存。', 'ok');
    },

    setStatus(message, type = 'ok') {
      const el = $id('memory-validation');
      el.textContent = message;
      el.classList.remove('ok', 'warn', 'error');
      el.classList.add(type);
    },

    copyRootExtras(knownKeys) {
      const root = {};
      if (this._data && typeof this._data === 'object' && !Array.isArray(this._data)) {
        for (const [key, value] of Object.entries(this._data)) {
          if (!knownKeys.includes(key)) root[key] = value;
        }
      }
      return root;
    },

    blankCharacter() {
      return {
        core_desire: '',
        core_fear: '',
        bottom_line: '',
        speech_pattern: '',
        stress_response: '',
        recent_memory: '',
      };
    },

    uniqueName(obj, baseName) {
      let name = baseName;
      let i = 2;
      while (Object.prototype.hasOwnProperty.call(obj, name)) {
        name = `${baseName}${i}`;
        i += 1;
      }
      return name;
    },
  };

  // ────────────────────────────────
  // 2d. 全局模式切换器
  // ────────────────────────────────
  const ModeSwitcher = {
    switchMode(mode) {
      $$('.mode-btn').forEach(el => el.classList.toggle('active', el.dataset.mode === mode));
      $$('.asset-module-btn').forEach(el => {
        const key = el.dataset.mode;
        el.classList.toggle('active', key === mode || (mode === 'files' && key === 'assets'));
      });
      $id('app').classList.remove('memory-focused');
      document.body.dataset.workspaceMode = mode;
      const crumb = document.querySelector('.global-mode-bar .mode-brand');
      if (crumb) {
        const labels = {
          chat: '总控台 / 墨核 Studio',
          chapter: '下一章生成 / 4500-5000 字',
          'author-memory': '作者偏好 / 长期创作习惯',
          materials: '素材收集 / 可复用写法',
          breakdown: '拆文 / 结构分析',
          distill: '蒸馏 / 技法沉淀',
          style: '文风选择与提取',
          memory: '世界记忆 / 角色与连续性',
          files: '资产目录 / 小说项目',
          assets: '资产目录 / 小说项目',
          outline: '当前小说 / 大纲图',
          plot: '当前小说 / 情节图',
          relations: '当前小说 / 人物关系图',
          chapters: '当前小说 / 章节正文',
          settings: '项目设置 / 模型与插件',
        };
        crumb.textContent = labels[mode] || '首页 / 墨核 Studio';
      }
      if (mode === 'chat') {
        MemoryEditor.switchTab('sessions');
        Editor.showOverview();
        $id('chat-input').focus();
      } else if (mode === 'chapter') {
        MemoryEditor.switchTab('sessions');
        Workflow.openModal();
      } else if (mode === 'author-memory') {
        openSettings('author-memory');
      } else if (mode === 'materials') {
        openSettings('materials');
      } else if (mode === 'breakdown') {
        MemoryEditor.switchTab('sessions');
        this.activateTool('break');
      } else if (mode === 'distill') {
        MemoryEditor.switchTab('sessions');
        this.activateTool('distill');
      } else if (mode === 'style') {
        MemoryEditor.switchTab('sessions');
        this.activateTool('style');
      } else if (mode === 'memory') {
        MemoryEditor.switchTab('memory', MemoryEditor._currentFile || 'character_models.json');
      } else if (mode === 'settings') {
        $id('modal-config').classList.remove('hidden');
      } else if (mode === 'outline' || mode === 'plot') {
        MemoryEditor.switchTab('sessions');
        Editor.switchView(mode);
      } else if (mode === 'relations') {
        MemoryEditor.switchTab('memory', 'character_models.json');
      } else if (mode === 'chapters') {
        MemoryEditor.switchTab('sessions');
        Editor.switchView('chapters');
      } else if (mode === 'assets') {
        MemoryEditor.switchTab('sessions');
        Editor.showAssetDirectory();
      } else if (mode === 'files') {
        MemoryEditor.switchTab('sessions');
        document.getElementById('app').classList.remove('files-collapsed');
        Editor.showAssetDirectory();
        SearchPanel.updateRootLabel();
      }
    },

    activateTool(toolKey) {
      const tab = document.querySelector(`.toolbar-tabs .tab[data-tool="${toolKey}"]`);
      if (tab) tab.click();
      if (toolKey === 'style') {
        state.activeTool = 'custom';
        state.systemPrompt = '你是文风选择与提取助手。根据用户提供的文本或目标小说，提取文风特征、禁用直白词、适用场景，并建议正文 Agent 可调用的文风 Skill。';
        $id('chat-input').placeholder = '粘贴文风样本，或描述目标风格...';
        toast('已进入文风选择/提取模式');
      }
      $id('chat-input').focus();
    },
  };

  // ────────────────────────────────
  // 3. 会话管理模块
  // ────────────────────────────────
  const Sessions = {
    scopeKey() {
      return state.currentNovel ? ('novel:sessions:' + normalizePath(state.currentNovel)) : 'novel:sessions:global';
    },

    init() {
      try {
        const raw = localStorage.getItem(this.scopeKey()) || (!state.currentNovel ? localStorage.getItem('novel:sessions') : null);
        if (raw) state.sessions = JSON.parse(raw);
      } catch {}
      if (state.sessions.length === 0) {
        // 默认创建一个欢迎会话
        this.create(state.currentNovel ? '当前小说总控对话' : '全局总控对话');
      } else {
        this.render();
        this.activate(state.sessions[0].id);
      }
    },

    reloadForCurrentNovel() {
      state.sessions = [];
      state.activeSessionId = null;
      this.init();
      Chat.renderMessages();
    },

    create(title) {
      const s = {
        id: uid(),
        title: title || '新对话',
        novelPath: state.currentNovel || null,
        messages: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      state.sessions.unshift(s);
      this.persist();
      this.render();
      this.activate(s.id);
      return s;
    },

    activate(id) {
      state.activeSessionId = id;
      this.render();
      Chat.renderMessages();
      // 高亮当前会话
      $$('.session-item').forEach(el => {
        el.classList.toggle('active', el.dataset.id === id);
      });
    },

    remove(id) {
      state.sessions = state.sessions.filter(s => s.id !== id);
      this.persist();
      this.render();
      if (state.activeSessionId === id && state.sessions.length > 0) {
        this.activate(state.sessions[0].id);
      } else if (state.activeSessionId === id) {
        state.activeSessionId = null;
        Chat.renderMessages();
      }
    },

    getCurrent() {
      return state.sessions.find(s => s.id === state.activeSessionId);
    },

    addMessage(role, content, extra) {
      const s = this.getCurrent();
      if (!s) return;
      s.messages.push({ role, content, ...extra, time: new Date().toISOString() });
      s.updatedAt = new Date().toISOString();
      this.persist();
      this.render(); // 更新标题时间戳
    },

    persist() {
      // 只保存最近 50 条消息避免 localStorage 溢出
      const slim = state.sessions.map(s => ({
        ...s,
        novelPath: state.currentNovel || s.novelPath || null,
        messages: s.messages.slice(-50),
      }));
      localStorage.setItem(this.scopeKey(), JSON.stringify(slim));
    },

    render() {
      const list = $id('session-list');
      const empty = $id('session-empty');

      // 清除旧的 session-item（保留 empty）
      list.querySelectorAll('.session-item').forEach(el => el.remove());

      if (state.sessions.length === 0) {
        empty.classList.remove('hidden');
        return;
      }
      empty.classList.add('hidden');

      state.sessions.forEach(s => {
        const el = document.createElement('div');
        el.className = 'session-item' + (s.id === state.activeSessionId ? ' active' : '');
        el.dataset.id = s.id;

        // 取最后一条用户消息作为标题预览
        const lastMsg = [...s.messages].reverse().find(m => m.role === 'user');

        el.innerHTML = `
          <span class="session-dot"></span>
          <span class="session-title-text">${esc(s.title)}</span>
          <span class="session-time" style="margin-left:auto;font-size:10px;color:var(--text-faint);flex-shrink:0;">${fmtTime(s.updatedAt)}</span>
          <button class="session-delete" type="button" title="删除对话">×</button>
        `;
        el.onclick = (e) => {
          if (e.target.closest('.session-delete')) return;
          this.activate(s.id);
        };
        const del = el.querySelector('.session-delete');
        if (del) {
          del.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (confirm('删除此对话？')) this.remove(s.id);
          };
        }

        // 右键可删除
        el.oncontextmenu = (e) => {
          e.preventDefault();
          if (confirm('删除此对话？')) this.remove(s.id);
        };

        list.appendChild(el);
      });
    },
  };

  // ────────────────────────────────
  // 4. AI 对话模块
  // ────────────────────────────────
  const Chat = {
    shouldRouteToWorkflow(text) {
      const t = String(text || '').trim();
      if (!t) return false;
      const hasChapterIntent = /(下一章|下章|第\s*\d{1,4}\s*[章节章回]|继续写|生成正文|正文生成|开始写|写第\s*\d{1,4}\s*章)/.test(t);
      const hasWorkflowIntent = /(按.*工作流|交给.*Agent|多智能体|总控|章纲.*正文|一章一章)/i.test(t);
      const asksOnly = /^(为什么|怎么|如何|你觉得|是否|能不能|可以吗|解释|分析一下)/.test(t);
      return (hasChapterIntent || hasWorkflowIntent) && !asksOnly;
    },

    renderMessages() {
      const s = Sessions.getCurrent();
      const container = $id('chat-messages');
      const welcome = $id('chat-welcome');

      if (!s || s.messages.length === 0) {
        welcome.classList.remove('hidden');
        container.querySelectorAll('.msg').forEach(el => el.remove());
        return;
      }

      welcome.classList.add('hidden');
      // 清除旧消息
      container.querySelectorAll('.msg, .msg-typing').forEach(el => el.remove());

      s.messages.forEach((msg, idx) => {
        const isUser = msg.role === 'user';
        const div = document.createElement('div');
        div.className = `msg ${isUser ? 'msg-user' : 'msg-bot'}`;
        div.dataset.idx = idx;

        let html = `<div class="msg-bubble">`;

        // ── Bot 消息：供应商返回的推理片段（可展开/折叠）──
        if (!isUser && msg._hasThinking && msg._thinking) {
          html += `<div class="thinking-block" onclick="event.stopPropagation();this.classList.toggle('thinking-open')">
            <div class="thinking-header">
              <span class="thinking-icon">🧠</span>
              <span class="thinking-label">模型推理片段</span>
              <span class="thinking-toggle">▶ 展开查看</span>
            </div>
            <div class="thinking-body"><pre>${msg._thinking}</pre></div>
          </div>`;
        }

        // 渲染图片
        if (msg.images && msg.images.length > 0) {
          html += msg.images.map(img =>
            `<img class="msg-img" src="${toDataURL(img.data, img.mime)}" alt="图片" />`
          ).join('');
        }
        // 渲染文本（支持完整 Markdown）
        if (msg.content) {
          html += this.renderMarkdown(msg.content);
        }
        // 流式输出中：如果还没有内容但有 thinking，显示加载提示
        if (!isUser && !msg.content && msg._hasThinking) {
          html += '<span class="streaming-hint">正在生成回复...</span>';
        }

        // ── 工作流 Polisher 批注卡片 ──
        if (!isUser && msg._workflow && msg._annotations && msg._annotations.length > 0) {
          html += `<div class="polisher-diff">`;
          html += `<div class="polisher-diff-head">Polisher 批注（${msg._annotations.length} 条）</div>`;
          msg._annotations.forEach((ann, aidx) => {
            const type = esc(ann.type || ann.category || 'general');
            const reason = esc(ann.reason || ann.description || '无说明');
            const suggestion = esc(ann.suggestion || ann.replacement || '');
            const original = esc(ann.original || ann.before || ann.source || '');
            const applied = (msg._appliedAnnotations || []).includes(aidx);
            const canApply = !!(ann.original || ann.before || ann.source) && !!(ann.suggestion || ann.replacement || ann.after);
            html += `<div class="polisher-annotation ${applied ? 'applied' : ''}" data-aidx="${aidx}">
              <div class="annotation-type">${type}</div>
              ${original ? `<div class="annotation-original">原文：${original}</div>` : ''}
              <div class="annotation-reason">${reason}</div>
              ${suggestion ? `<div class="annotation-suggestion">建议：${suggestion}</div>` : ''}
              <div class="annotation-actions">
                <button class="btn-polish-apply" onclick="Workflow.applyAnnotation(${idx}, ${aidx})" ${(!canApply || applied) ? 'disabled' : ''}>${applied ? '已应用' : '应用'}</button>
              </div>
            </div>`;
          });
          html += `<div class="polisher-diff-actions">
            <button class="btn-polish-adopt" onclick="Workflow.writeToFinal()">✅ 打开/采纳成稿文件</button>
          </div>`;
          html += `</div>`;
        }
        html += `</div>`;

        // ── 消息操作栏（hover 显示）──
        if (msg.content && !state.isGenerating) {
          html += `<div class="msg-actions">`;
          html += `<button class="msg-action-btn" onclick="Chat.copyMessage(${idx})" title="复制">📋</button>`;
          if (!isUser) {
            html += `<button class="msg-action-btn import" data-action="import" onclick="Chat.importMessageToMaterial(${idx}, false)" title="导入素材">&#128230;</button>`;
            html += `<button class="msg-action-btn" onclick="Chat.regenerate(${idx})" title="重新生成">🔄</button>`;
          }
          html += `</div>`;
        }

        html += `<div class="msg-meta">${fmtTime(msg.time)}</div>`;

        div.innerHTML = html;
        container.appendChild(div);
      });

      // 滚动到底部
      container.scrollTop = container.scrollHeight;
    },

    showTyping() {
      const container = $id('chat-messages');
      this.hideTyping();
      const el = document.createElement('div');
      el.className = 'msg msg-bot msg-typing';
      el.id = 'typing-indicator';
      el.setAttribute('aria-label', 'AI 正在思考');
      el.innerHTML = '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span>';
      container.appendChild(el);
      container.scrollTop = container.scrollHeight;
    },

    hideTyping() {
      const el = $id('typing-indicator');
      if (el) el.remove();
    },

    /** 完整 Markdown → HTML 渲染（标题/列表/代码块/引用/粗斜体/表格） */
    renderMarkdown(text) {
      // 如果有 marked 库就用它
      if (typeof marked !== 'undefined') {
        try {
          return marked.parse(text);
        } catch {}
      }
      // fallback: 手动实现基础 Markdown
      let html = esc(text);
      // 代码块 ```
      html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (m, lang, code) =>
        `<pre class="code-block"><code>${code}</code></pre>`);
      // 行内代码
      html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
      // 标题
      html = html.replace(/^### (.+)$/gm, '<h4>$1</h4>')
                 .replace(/^## (.+)$/gm, '<h3>$1</h3>')
                 .replace(/^# (.+)$/gm, '<h2>$1</h2>');
      // 引用
      html = html.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');
      // 粗体 + 斜体
      html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
                 .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
                 .replace(/\*(.+?)\*/g, '<em>$1</em>');
      // 无序列表
      html = html.replace(/^[-*] (.+)$/gm, '<li>$1</li>');
      html = html.replace(/(<li>[\s\S]*?<\/li>)/g, '<ul>$1</ul>');
      // 表格（简单版）
      html = html.replace(/^\|(.+)\|$/gm, (m, cells) => {
        const tds = cells.split('|').map(c => c.trim()).filter(c => c);
        if (tds.every(c => /^[-:]+$/.test(c))) return ''; // 分隔行
        return '<tr>' + tds.map(c => `<td>${c}</td>`).join('') + '</tr>';
      });
      html = html.replace(/(<tr>[\s\S]*?<\/tr>)/g, '<table>$1</table>');
      // 换行（最后一个处理）
      html = html.replace(/\n/g, '<br>');
      // 修复列表和表格的 br
      html = html.replace(/<\/li><br>/g, '</li>');
      html = html.replace(/<\/tr><br>/g, '</tr>');
      html = html.replace(/<br><ul>/g, '<ul>');
      html = html.replace(/<\/ul><br>/g, '</ul>');
      html = html.replace(/<br><table>/g, '<table>');
      html = html.replace(/<\/table><br>/g, '</table>');
      return html;
    },

    /** 复制消息内容到剪贴板 */
    async importMessageToMaterial(idx, useBrief = false) {
      const s = Sessions.getCurrent();
      if (!s || !s.messages[idx]) return;
      const msg = s.messages[idx];
      const text = useBrief ? (msg._inspirationBrief || msg.content || '') : (msg.content || '');
      if (!text.trim()) { toast('没有可导入的内容'); return; }
      try {
        const res = await fetch('/api/inspiration/materials/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: useBrief ? 'workflow_inspiration' : 'chat_message',
            novelPath: state.currentNovel || '',
            tags: useBrief ? ['Inspiration', '工作流'] : ['聊天记录'],
            items: [{
              category: useBrief ? 'description_methods' : 'dialogue',
              title: useBrief ? '灵感处理' : (text.slice(0, 24) || '聊天消息'),
              content: text,
              reusable_pattern: text,
              risk_notes: '仅提炼写法，不覆盖小说事实',
            }],
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || '导入素材失败');
        const saved = data.items && data.items[0];
        if (window.MaterialCenter && saved) {
          await MaterialCenter.openAfterImport(saved, { status: '聊天内容已进入素材处理中心，可继续改写为可复用模式。' });
        } else if (window.MaterialCenter) {
          await MaterialCenter.load(true);
        }
        toast('已导入素材库');
      } catch (err) {
        toast('导入素材失败: ' + err.message);
      }
    },

    copyMessage(idx) {
      const s = Sessions.getCurrent();
      if (!s || !s.messages[idx]) return;
      const text = s.messages[idx].content || '';
      navigator.clipboard.writeText(text).then(() => {
        toast('📋 已复制到剪贴板');
      }).catch(() => {
        // fallback
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        toast('📋 已复制');
      });
    },

    /** 重新生成某条 bot 消息 */
    regenerate(idx) {
      const s = Sessions.getCurrent();
      if (!s || state.isGenerating) return;
      // 找到这条 bot 消息之前的最后一条 user 消息
      let userIdx = idx - 1;
      while (userIdx >= 0 && s.messages[userIdx].role !== 'user') userIdx--;
      if (userIdx < 0) { toast('找不到对应的用户消息'); return; }

      // 删除这条 bot 消息及之后的所有消息
      const userMsg = s.messages[userIdx];
      s.messages = s.messages.slice(0, userIdx + 1);
      Sessions.persist();
      this.renderMessages();

      // 把用户消息重新填入输入框并自动发送
      $id('chat-input').value = userMsg.content;
      this.send();
    },

    async send() {
      const input = $id('chat-input');
      const text = input.value.trim();
      if (!text) return;
      if (!state.isModelReady) {
        $id('modal-config').classList.remove('hidden');
        toast('⚠️ 请先配置 AI 模型');
        return;
      }
      if (state.isGenerating) return;

      state.isGenerating = true;
      $id('btn-send').disabled = false;  // 不禁用，改成停止按钮
      $id('btn-send').innerHTML = '⏹';
      $id('btn-send').classList.add('btn-stop');

      const userContent = text;

      // 添加到本地会话
      Sessions.addMessage('user', userContent);

      // 清空输入
      input.value = '';
      ImgPreview.clear();

      this.renderMessages();
      this.showTyping();

      try {
        // 构建历史消息（当前会话最近20条，跳过空内容和当前这条）
        const sess = Sessions.getCurrent();
        const history = (sess ? sess.messages : [])
          .filter(m => m.content && m.content.trim())  // 跳过空内容（如流式输出中的占位）
          .slice(-20)
          .map(m => ({
            role: m.role === 'bot' ? 'assistant' : 'user',
            content: m.content,
          }));

        const preview = await MaterialContextPreview.ensure('chat', { text }, true);
        if (!preview.confirmed) {
          state.isGenerating = false;
          state.abortController = null;
          $id('btn-send').disabled = false;
          $id('btn-send').innerHTML = '➤';
          $id('btn-send').classList.remove('btn-stop');
          input.value = text;
          const s = Sessions.getCurrent();
          if (s && s.messages.length && s.messages[s.messages.length - 1].role === 'user' && s.messages[s.messages.length - 1].content === userContent) {
            s.messages.pop();
            Sessions.persist();
          }
          this.hideTyping();
          this.renderMessages();
          toast('已命中素材，可取消不需要的条目后再次发送');
          return;
        }
        const materialContext = preview.context;

        if (this.shouldRouteToWorkflow(text)) {
          this.hideTyping();
          const s = Sessions.getCurrent();
          if (s) {
            s.messages.push({
              role: 'bot',
              content: '已转入多 Agent 下一章生成。右侧工作台会显示每个 Agent 的任务、临时产物和失败原因；你可以圈选内容要求返工。',
              time: new Date().toISOString(),
            });
            Sessions.persist();
            this.renderMessages();
          }
          await Workflow.startFromChat(text, materialContext);
          return;
        }

        const systemPrompt = appendMaterialContext(state.systemPrompt || '', materialContext);

        // 创建中断控制器（支持停止生成）
        state.abortController = new AbortController();

        // 使用 SSE 流式端点，支持供应商 reasoning 片段 + 多轮上下文
        const res = await fetch(`${API_BASE}/chat/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: text,
            history: history,
            system_prompt: systemPrompt || undefined,
            material_context: materialContext.items && materialContext.items.length ? materialContext : undefined,
            agent_skill_bindings: getAgentSkillBindingsPayload(),
            novel_path: state.currentNovel || null,
            ...ModelConfig.getPayload(),
          }),
          signal: state.abortController.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        // 解析 SSE 流
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let botMsgObj = null;  // bot 消息对象（含 thinking + content）
        let thinkingHtml = '';
        let contentText = '';
        let thinkingVisible = false;  // 是否展开了思考区

        this.hideTyping();
        // 预创建 bot 消息（带思考区域占位）
        const s = Sessions.getCurrent();
        botMsgObj = {
          role: 'bot',
          content: '',
          time: new Date().toISOString(),
          _thinking: '',
          _hasThinking: false,
        };
        s.messages.push(botMsgObj);
        this.renderMessages();  // 渲染空消息（显示思考区域骨架）

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';  // 保留不完整的行

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            try {
              const event = JSON.parse(line.slice(6));

              if (event.type === 'thinking') {
                // 思考内容（可折叠）
                thinkingHtml += esc(event.content);
                botMsgObj._thinking = thinkingHtml;
                botMsgObj._hasThinking = true;
              } else if (event.type === 'content') {
                // 正文内容（逐 token 追加）
                contentText += event.text;
                botMsgObj.content = contentText;
              } else if (event.type === 'done') {
                // 流结束，用完整内容替换
                if (event.full_content) botMsgObj.content = event.full_content;
                if (event.full_thinking) {
                  botMsgObj._thinking = esc(event.full_thinking);
                  botMsgObj._hasThinking = true;
                }
              } else if (event.type === 'error') {
                throw new Error(event.error);
              }

              // 增量渲染（每收到一个事件刷新一次，打字机效果）
              this.renderMessages();
            } catch (e) {
              if (e.message && !e.message.includes('JSON')) console.warn('[SSE parse]', e.message);
            }
          }
        }

        // 如果最终没有内容但有错误提示
        if (!contentText && !thinkingHtml) {
          botMsgObj.content = '(模型未返回内容，可能需要检查 API Key 或模型名称)';
          this.renderMessages();
        }

      } catch (err) {
        // AbortError = 用户主动停止
        if (err.name === 'AbortError') {
          console.log('[Chat] 用户停止了生成');
          // 保留已生成的内容，添加停止标记
          if (botMsgObj && !botMsgObj.content) {
            botMsgObj.content = '（已停止生成）';
          } else if (botMsgObj) {
            botMsgObj.content += '\n\n_[已停止]_';
          }
          this.renderMessages();
        } else {
          console.error('[Chat] send error:', err);
          const message = formatApiFetchError(err);
          Sessions.addMessage('bot', `❌ 出错了: ${message}`);
          toast(message, 5200);
          this.hideTyping();
          this.renderMessages();
        }
      } finally {
        state.isGenerating = false;
        state.abortController = null;
        $id('btn-send').disabled = false;
        $id('btn-send').innerHTML = '➤';
        $id('btn-send').classList.remove('btn-stop');
      }
    },

    typeWriter(text) {
      return new Promise(resolve => {
        this.hideTyping();
        const s = Sessions.getCurrent();
        if (!s) { resolve(); return; }

        // 先创建一个空 bot 消息占位
        const msgObj = { role: 'bot', content: '', time: new Date().toISOString() };
        s.messages.push(msgObj);

        // 找到刚添加的消息 DOM 元素并实时更新
        this.renderMessages();
        const lastMsg = $id('chat-messages').lastElementChild;
        const bubble = lastMsg?.querySelector('.msg-bubble');
        if (!bubble) { resolve(); return; }

        let i = 0;
        const speed = 18; // ms per char

        function tick() {
          if (i < text.length) {
            i++;
            bubble.textContent = text.slice(0, i);
            // 自动滚动
            const container = $id('chat-messages');
            container.scrollTop = container.scrollHeight;
            setTimeout(tick, speed);
          } else {
            msgObj.content = text; // 保存完整文本
            resolve();
          }
        }
        tick();
      });
    },
  };

  // ────────────────────────────────
  // 5. 图片上传 & 预览模块
  // ────────────────────────────────
  const FileAttach = {
    imageNote(fileName, file) {
      const sizeKb = file && Number.isFinite(file.size) ? Math.max(1, Math.round(file.size / 1024)) : 0;
      return [
        '图片文件：' + fileName,
        file && file.type ? '类型：' + file.type : '',
        sizeKb ? '大小：' + sizeKb + ' KB' : '',
        '说明：已作为 Inspiration 素材登记，后续可补充视觉分析结果。',
      ].filter(Boolean).join('\n');
    },

    async importFiles(files) {
      const picked = Array.from(files || []).filter(Boolean);
      if (!picked.length) return;
      try {
        let count = 0;
        let firstSaved = null;
        for (const file of picked) {
          const fallbackName = file.type && file.type.startsWith('image/') ? 'pasted-image.png' : 'untitled.txt';
          const fileName = file.name || fallbackName;
          const isText = file.type.startsWith('text/') || /\.(txt|md|markdown|json|csv|log|srt|vtt|ass|html|htm|xml|css|js|ts|py|yml|yaml)$/i.test(fileName);
          const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(fileName);
          const content = isText ? await fileToText(file) : this.imageNote(fileName, file);
          const sourceTag = isText ? '文件导入' : (isImage ? '图片导入' : '文件导入');
          const dataUrl = await fileToDataUrl(file);
          const data = await MaterialCenter.requestJSON('/api/inspiration/materials/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: fileName,
              novelPath: state.currentNovel || '',
              tags: [sourceTag],
              files: [{
                name: fileName,
                mime: file.type || '',
                dataUrl,
                content: content.slice(0, 12000),
                category: isImage ? 'scene_descriptions' : 'description_methods',
                title: (fileName.replace(/\.[^.]+$/, '') || fileName).slice(0, 36),
                reusable_pattern: isImage ? '' : content.slice(0, 12000),
                tags: [sourceTag],
                risk_notes: isImage ? '仅作为灵感素材登记；未覆盖小说事实，未做视觉分析' : '仅提炼写法，不覆盖小说事实',
              }],
            }),
          });
          if (!data.ok) throw new Error(data.error || (data.errors && data.errors[0]) || '文件导入失败');
          if (!firstSaved && data.items && data.items[0]) firstSaved = data.items[0];
          count += data.count || 1;
        }
        toast('已导入 ' + count + ' 个素材到素材库');
        if (window.MaterialCenter) {
          await MaterialCenter.openAfterImport(firstSaved, { status: '文件/图片已进入素材处理中心，可补充分析、归档或复用。' });
        }
      } catch (err) {
        toast('导入素材失败: ' + err.message);
      }
    },

    async importSelected() {
      const files = await pickFiles('.txt,.md,.markdown,.json,.csv,.log,.srt,.vtt,.ass,.html,.htm,.xml,.css,.js,.ts,.py,.yml,.yaml,.png,.jpg,.jpeg,.gif,.webp', true);
      await this.importFiles(files);
    },
  };

  const ImgPreview = {
    init() {
      const upload = $id('upload-img');
      if (upload) {
        upload.onchange = async (e) => {
          await this.importFiles(Array.from(e.target.files || []));
          e.target.value = '';
        };
      }

      const input = $id('chat-input');
      if (input) {
        input.addEventListener('paste', async (e) => {
          const items = e.clipboardData?.items;
          if (!items) return;
          const files = [];
          for (const item of items) {
            if (item.type.startsWith('image/')) {
              const file = item.getAsFile();
              if (file) files.push(file);
            }
          }
          if (!files.length) return;
          e.preventDefault();
          await this.importFiles(files);
        });
      }
    },

    async importFiles(files) {
      const images = Array.from(files || []).filter(file => file && file.type && file.type.startsWith('image/'));
      if (!images.length) return;
      await FileAttach.importFiles(images);
      this.clear();
    },

    addFromFile(file) {
      return this.importFiles([file]);
    },

    clear() {
      state.pendingImages = [];
      const bar = $id('img-preview-bar');
      if (bar) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
      }
    },

    remove(index) {
      state.pendingImages.splice(index, 1);
      this.render();
    },

    render() {
      const bar = $id('img-preview-bar');
      if (!bar) return;
      if (state.pendingImages.length === 0) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
        return;
      }
      bar.classList.remove('hidden');
      bar.innerHTML = state.pendingImages.map((img, i) =>
        '<div class="img-preview-thumb">' +
          '<img src="' + toDataURL(img.base64, img.type) + '" alt="' + esc(img.name) + '" />' +
          '<button class="remove-btn" onclick="window.__nvImgRemove(' + i + ')">&times;</button>' +
        '</div>'
      ).join('');
    },
  };

  window.__nvImgRemove = (i) => ImgPreview.remove(i);

  // ────────────────────────────────
  // 6.5 文件搜索模块
  // ────────────────────────────────
  const SearchPanel = {
    _lastQuery: '',

    open() {
      const modal = $id('modal-search');
      if (!modal) return;
      modal.classList.remove('hidden');
      this.updateRootLabel();
      setTimeout(() => $id('search-input').focus(), 0);
    },

    close() {
      const modal = $id('modal-search');
      if (!modal) return;
      modal.classList.add('hidden');
    },

    currentScope() {
      return $id('search-scope').value;
    },

    currentRoot() {
      const scope = this.currentScope();
      if (scope === 'current-novel') return state.currentNovel || DEFAULT_CWD;
      if (scope === 'current-dir') return state.cwd || state.currentNovel || DEFAULT_CWD;
      return WORKSPACE_ROOT;
    },

    updateRootLabel() {
      const root = this.currentRoot();
      $id('search-root-label').textContent = `搜索范围：${root}`;
    },

    async run() {
      const query = $id('search-input').value.trim();
      this._lastQuery = query;
      if (!query) {
        $id('search-status').textContent = '请输入搜索关键词。';
        $id('search-results').innerHTML = '';
        return;
      }

      const root = this.currentRoot();
      this.updateRootLabel();
      $id('search-status').textContent = '正在搜索...';
      $id('search-results').innerHTML = '';

      const params = new URLSearchParams({ q: query, root });
      try {
        const [nameRes, grepRes] = await Promise.allSettled([
          this.fetchJson(`/api/search?${params.toString()}`, 5200),
          this.fetchJson(`/api/grep?${params.toString()}`, 5600),
        ]);
        const nameData = nameRes.status === 'fulfilled' ? nameRes.value : { results: [], truncated: true, error: nameRes.reason?.message };
        const grepData = grepRes.status === 'fulfilled' ? grepRes.value : { results: [], truncated: true, error: grepRes.reason?.message };
        const results = this.mergeResults(nameData.results, grepData.results);
        const truncated = !!(nameData.truncated || grepData.truncated);
        const partialError = nameData.error || grepData.error;

        if (!results.length) {
          $id('search-status').textContent = truncated ? '结果已截断，未找到匹配项。' : '未找到匹配项。';
          $id('search-results').innerHTML = '<div class="search-empty">没有找到匹配结果</div>';
          return;
        }

        $id('search-status').textContent = `找到 ${results.length} 条结果${truncated ? '（已截断）' : ''}${partialError ? ' · 部分搜索超时' : ''}`;
        $id('search-results').innerHTML = results.map((item) => this.renderResult(item, query)).join('');
      } catch (err) {
        $id('search-status').textContent = `搜索失败：${err.message}`;
        $id('search-results').innerHTML = '<div class="search-empty">搜索失败</div>';
      }
    },

    async fetchJson(url, timeoutMs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (err) {
        if (err.name === 'AbortError') throw new Error('超时');
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },

    mergeResults(nameResults = [], grepResults = []) {
      const byPath = new Map();
      const put = (item, source) => {
        if (!item || !item.path) return;
        const key = normalizePath(item.path).toLowerCase();
        const prev = byPath.get(key);
        const next = prev ? { ...prev, ...item } : { ...item };
        const score = Math.max(prev?.score || 0, item.score || 0);
        next.score = score + (source === 'content' ? 42 : 0);
        next.matchSource = prev?.matchSource === 'content' || source === 'content' ? 'content' : 'name';
        if (item.hits?.length || prev?.hits?.length) next.hits = item.hits || prev.hits;
        byPath.set(key, next);
      };
      (nameResults || []).forEach(item => put(item, 'name'));
      (grepResults || []).forEach(item => put(item, 'content'));
      return [...byPath.values()]
        .sort((a, b) => (b.score || 0) - (a.score || 0))
        .slice(0, 100);
    },

    renderResult(item, query) {
      const title = item.name || basenameFromPath(item.path);
      const pathLabel = item.path || '';
      const sizeLabel = typeof item.size === 'number' ? this.formatSize(item.size) : '';
      const sourceLabel = item.matchSource === 'content' ? '正文' : '文件名';
      const kindLabel = item.isDir ? '目录' : `${item.kind || '文件'} · ${sourceLabel}`;
      const snippet = Array.isArray(item.hits) && item.hits.length
        ? item.hits.map((hit) => `${hit.line}: ${hit.text}`).join('\n')
        : (item.path || '');
      return `
        <div class="search-result" data-path="${esc(item.path)}" data-is-dir="${item.isDir ? '1' : '0'}" data-name="${esc(title)}">
          <div class="search-result-head">
            <div class="search-result-title">${highlightText(title, query)}</div>
            <div class="search-result-meta">${esc(kindLabel)}${sizeLabel ? ` · ${esc(sizeLabel)}` : ''}</div>
          </div>
          <div class="search-result-path">${highlightText(pathLabel, query)}</div>
          <div class="search-result-snippet">${highlightText(snippet, query)}</div>
        </div>
      `;
    },

    formatSize(bytes) {
      if (!Number.isFinite(bytes)) return '';
      if (bytes < 1024) return `${bytes}B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
      return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
    },

    activateResult(el) {
      const path = el.dataset.path;
      const isDir = el.dataset.isDir === '1';
      const name = el.dataset.name || basenameFromPath(path);
      if (!path) return;
      if (isDir) {
        FileTree.load(path);
        this.close();
        toast(`已切换到目录：${name}`);
        return;
      }
      Editor.openFile(path, name);
      FileTree.selectPath(path);
      this.close();
    },
  };

  // ────────────────────────────────
  // 6. 文件目录树模块
  // ────────────────────────────────
  const FileTree = {
    _cache: {},  // path -> entries[] 缓存
    _expanded: new Set(),  // 展开的目录路径集合

    async loadNovels() {
      try {
        const res = await fetch('/api/novels');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        state.novelProjects = data.novels || [];
        state.currentNovel = data.current || null;
        this.renderNovelSelector();
        if (state.currentNovel) WorkspaceDock.asset();
        else WorkspaceDock.empty();
        if (MemoryEditor._currentFile === 'character_models.json') CharacterManager.load();
      } catch (err) {
        console.error('[FileTree] loadNovels failed:', err);
      }
    },

    renderNovelSelector() {
      const select = $id('novel-select');
      const current = state.currentNovel || '';
      select.innerHTML = '<option value="" class="empty-option">选择小说项目...</option>';
      state.novelProjects.forEach(p => {
        const opt = document.createElement('option');
        opt.value = p.path;
        opt.textContent = (p.title || basenameFromPath(p.path) || p.path) + (p.discovered ? ' · 扫描' : '');
        opt.title = p.path;
        opt.selected = p.path === current;
        select.appendChild(opt);
      });
      // 如果有当前项目但未在列表中，补一个
      if (current && !state.novelProjects.some(p => p.path === current)) {
        const opt = document.createElement('option');
        opt.value = current;
        opt.textContent = current;
        opt.selected = true;
        select.appendChild(opt);
      }
    },

    async selectNovel(projectPath) {
      if (!projectPath) return;
      try {
        const res = await fetch('/api/novels/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: projectPath }),
        });
        const data = await res.json();
        if (!data.ok) { toast('❌ ' + (data.error || '切换失败')); return; }
        state.currentNovel = projectPath;
        state.novelProjects = data.novels || [];
        this.renderNovelSelector();
        Sessions.reloadForCurrentNovel();
        this.load(projectPath);
        Editor.switchView('outline');
        if (MemoryEditor._currentFile === 'character_models.json') CharacterManager.load();
        this.updateWatchers();
      } catch (err) {
        toast('❌ 切换小说项目失败: ' + err.message);
      }
    },

    selectPath(targetPath) {
      if (!targetPath) return;
      const path = normalizePath(targetPath);
      const dir = path.endsWith('/') ? path : dirnameFromPath(path);
      if (dir) {
        this.load(dir);
      }
      setTimeout(() => {
        const matches = [...$$('.tree-node')].filter(node => normalizePath(node.dataset.path) === path);
        if (matches.length) {
          matches[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
          matches[0].classList.add('selected');
        }
      }, 120);
    },

    async load(targetPath) {
      const dir = targetPath || state.currentNovel || DEFAULT_CWD;
      state.cwd = dir;
      this.updatePathBreadcrumb(dir);
      const tree = $id('filetree');
      if (tree) tree.innerHTML = Skeleton.tree(6);

      try {
        const res = await fetch(`/api/list?path=${encodeURIComponent(dir)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        this._cache[dir] = data.entries || [];
        this.render(this.normalizeEntries(data.entries || [], dir), dir);
      } catch (err) {
        console.error('[FileTree] load failed:', err);
        $id('filetree').innerHTML = `<div class="tree-empty">⚠️ 无法加载目录<br><small>${esc(dir)}</small></div>`;
      }
    },

    /** 更新文件监听器：同时监听当前小说根目录和 docs 根目录 */
    updateWatchers() {
      const dirs = [];
      if (state.currentNovel) dirs.push(state.currentNovel);
      dirs.push(DEFAULT_CWD);
      if (window.fanboxFs) {
        window.fanboxFs.watchSet(dirs);
        console.log('[FileTrack] watching', dirs);
      }
    },

    normalizeEntries(entries, dirPath) {
      const root = normalizePath(state.currentNovel || '');
      const dir = normalizePath(dirPath || '');
      if (!root || dir !== root) return entries;
      const allowed = new Set(NOVEL_ASSET_DIRS.concat(['meta.json']));
      return entries.filter(item => allowed.has(item.name));
    },

    render(entries, dirPath) {
      const tree = $id('filetree');
      tree.innerHTML = '';
      if (!entries.length) {
        tree.innerHTML = '<div class="tree-empty">空目录</div>';
        return;
      }
      const frag = document.createDocumentFragment();
      entries.forEach(item => frag.appendChild(this.createNode(item, 0)));
      tree.appendChild(frag);
    },

    createNode(item, depth) {
      const el = document.createElement('div');
      el.className = 'tree-node';
      el.style.paddingLeft = `${10 + depth * 16}px`;
      el.dataset.name = item.name;
      el.dataset.path = item.path;
      el.dataset.isDir = item.isDir ? '1' : '0';

      // 图标
      let icon, toggle;
      if (item.isDir) {
        const expanded = this._expanded.has(item.path);
        toggle = expanded ? '▼' : '▶';
        icon = expanded ? '📂' : '📁';
      } else {
        toggle = '';
        const e = (item.name.split('.').pop() || '').toLowerCase();
        if (['md', 'markdown'].includes(e)) icon = '📝';
        else if (['json'].includes(e)) icon = '⚙️';
        else if (['txt'].includes(e)) icon = '📄';
        else if (['png','jpg','jpeg','gif','webp','svg'].includes(e)) icon = '🖼️';
        else icon = '📄';
      }

      el.innerHTML = `
        <span class="tree-toggle">${toggle}</span>
        <span class="tree-icon">${icon}</span>
        <span class="tree-name">${esc(item.name)}</span>
      `;

      if (item.isDir) {
        el.onclick = (e) => {
          e.stopPropagation();
          this.toggleDir(item, el, depth);
        };
        // 如果之前展开过，自动恢复子节点
        if (this._expanded.has(item.path)) {
          this.loadChildren(item, el, depth);
        }
      } else {
        el.onclick = (e) => {
          e.stopPropagation();
          FileTree.selectPath(item.path);
          Editor.openFile(item.path, item.name);
        };
      }
      return el;
    },

    /** 展开/折叠目录（异步加载子目录） */
    async toggleDir(item, el, depth) {
      const isExpanded = this._expanded.has(item.path);
      if (isExpanded) {
        // 折叠：移除子节点容器
        this._expanded.delete(item.path);
        el.querySelector('.tree-toggle').textContent = '▶';
        el.querySelector('.tree-icon').textContent = '📁';
        const next = el.nextElementSibling;
        if (next && next.classList.contains('tree-children')) next.remove();
      } else {
        // 展开：异步加载子目录
        this._expanded.add(item.path);
        el.querySelector('.tree-toggle').textContent = '▼';
        el.querySelector('.tree-icon').textContent = '📂';
        await this.loadChildren(item, el, depth);
      }
    },

    async loadChildren(item, el, depth) {
      // 先移除旧的子节点容器
      const old = el.nextElementSibling;
      if (old && old.classList.contains('tree-children')) old.remove();

      const container = document.createElement('div');
      container.className = 'tree-children';
      container.innerHTML = '<div class="tree-loading-sm">' + Skeleton.lines(3, 'tree-skeleton-line') + '</div>';
      el.after(container);

      try {
        const res = await fetch(`/api/list?path=${encodeURIComponent(item.path)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const entries = data.entries || [];
        this._cache[item.path] = entries;
        container.innerHTML = '';
        if (!entries.length) {
          container.innerHTML = '<div class="tree-empty-sm" style="padding-left:'+(10+(depth+1)*16)+'px;color:var(--text-3)">空</div>';
          return;
        }
        entries.forEach(child => container.appendChild(this.createNode(child, depth + 1)));
      } catch (err) {
        container.innerHTML = '<div class="tree-error-sm">⚠️ 加载失败</div>';
      }
    },

    updatePathBreadcrumb(dirPath) {
      const el = $id('filetree-path');
      // 解析路径，显示面包屑
      const sep = dirPath.includes('\\') ? '\\' : '/';
      const parts = dirPath.split(sep).filter(Boolean);
      // 简化：显示最后 2 级
      const last2 = parts.slice(-2).join(' / ');
      el.innerHTML = `<span class="path-item active">${esc(last2 || dirPath)}</span>`;
    },

    /** 上级目录 */
    goUp() {
      const sep = state.cwd.includes('\\') ? '\\' : '/';
      const parts = state.cwd.split(sep);
      if (parts.length > 1) {
        parts.pop();
        this.load(parts.join(sep));
      }
    },

    /** 文件变更闪烁（fs:changed 回调） */
    onFileChanged(dir, filename) {
      $$('.tree-node').forEach(node => {
        if (node.dataset.name === filename) {
          node.classList.remove('ripple-update');
          void node.offsetWidth;
          node.classList.add('ripple-update');
        }
      });
      // 如果当前打开的就是这个文件，自动刷新
      if (state.currentFile && state.currentFile.path.endsWith(filename)) {
        Editor.refreshCurrentFile();
      }
      // 刷新目录列表（如果有缓存）：包括当前浏览目录和小说根目录
      if (this._cache[dir]) {
        delete this._cache[dir];
        if (state.cwd === dir) this.load(dir);
      }
      // 如果当前小说根目录被改动，也刷新
      if (state.currentNovel && dir.startsWith(state.currentNovel) && state.cwd !== dir) {
        // 仅清除可能受影响的缓存
        Object.keys(this._cache).forEach(k => {
          if (k.startsWith(state.currentNovel)) delete this._cache[k];
        });
      }
    },
  };

  // ────────────────────────────────
  // 7. 文件编辑区模块
  // ────────────────────────────────
  const Editor = {
    _originalContent: '',  // 原始内容（用于检测修改）
    _isDirty: false,
    _graphTool: 'select',
    _linkSourceId: '',
    _selectedEdgeIndex: -1,

    async openFile(filePath, fileName) {
      state.currentFile = { path: filePath, name: fileName };
      $id('editor-placeholder').classList.add('hidden');
      $id('preview-content').classList.remove('hidden');
      $$('.tree-node').forEach(n => n.classList.remove('selected'));
      const selected = [...$$('.tree-node')].find(n => normalizePath(n.dataset.path) === normalizePath(filePath));
      if (selected) selected.classList.add('selected');

      // 从 server.js /api/read 加载真实文件内容
      try {
        const res = await fetch(`/api/read?path=${encodeURIComponent(filePath)}`);
        if (res.ok) {
          const data = await res.json();
          const content = data.content || '';
          this._originalContent = content;
          this._isDirty = false;
          this.displayContent(content, fileName);
          $id('editor-filename').textContent = fileName;
          $id('editor-info').textContent = `${content.length} 字符 · ${data.size || 0}B`;
          this.updateSaveStatus();
          return;
        }
      } catch (err) {
        console.error('[Editor] read failed:', err);
      }

      // fallback
      this.displayContent(`[无法读取文件: ${filePath}]`, fileName);
      $id('editor-filename').textContent = fileName;
      $id('editor-info').textContent = '读取失败';
    },

    displayContent(content, fileName) {
      const preview = $id('preview-content');
      // 用 contenteditable 的 div 实现可编辑 + Markdown 预览切换
      const isMd = fileName.endsWith('.md') || fileName.endsWith('.markdown');

      if (isMd && typeof marked !== 'undefined') {
        // Markdown 渲染为 HTML（只读预览模式）
        preview.innerHTML = marked.parse(content);
        preview.setAttribute('contenteditable', 'false');
        preview.classList.add('md-preview');
      } else {
        // 纯文本可编辑模式
        preview.textContent = content;
        preview.setAttribute('contenteditable', 'true');
        preview.classList.remove('md-preview');
      }

      // 代码高亮
      if (typeof hljs !== 'undefined') {
        preview.querySelectorAll('pre code').forEach(el => {
          try { hljs.highlightElement(el); } catch {}
        });
      }

      // 监听编辑修改
      preview.oninput = () => {
        this._isDirty = (preview.textContent !== this._originalContent);
        this.updateSaveStatus();
      };
    },

    /** 切换编辑/预览模式 */
    toggleEditMode() {
      const preview = $id('preview-content');
      const isEditing = preview.getAttribute('contenteditable') === 'true';
      if (isEditing) {
        // 切到预览
        const content = preview.textContent;
        const isMd = state.currentFile && state.currentFile.name.endsWith('.md');
        if (isMd && typeof marked !== 'undefined') {
          preview.innerHTML = marked.parse(content);
          preview.setAttribute('contenteditable', 'false');
          preview.classList.add('md-preview');
        }
      } else {
        // 切到编辑
        const content = this._originalContent;
        preview.textContent = content;
        preview.setAttribute('contenteditable', 'true');
        preview.classList.remove('md-preview');
      }
    },

    /** 保存文件到磁盘 */
    async save() {
      if (!state.currentFile) { toast('没有打开的文件'); return; }
      const preview = $id('preview-content');
      const isEditing = preview.getAttribute('contenteditable') === 'true';

      // 获取当前内容：编辑模式取 textContent，预览模式取原始内容
      let content;
      if (isEditing) {
        content = preview.textContent;
      } else {
        // 预览模式下，如果有修改需要从 textContent 重新获取
        // 但预览模式不可编辑，content 就是 _originalContent（除非外部改了）
        content = this._originalContent;
      }

      if (content === this._originalContent && !this._isDirty) {
        toast('文件未修改');
        return;
      }

      try {
        const res = await fetch('/api/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: state.currentFile.path,
            content: content,
          }),
        });
        const data = await res.json();
        if (data.ok) {
          this._originalContent = content;
          this._isDirty = false;
          this.updateSaveStatus();
          toast('✅ 已保存');
        } else if (data.conflict) {
          toast('⚠️ 文件已被外部修改，请刷新后重试');
        } else {
          toast('❌ 保存失败: ' + (data.error || '未知错误'));
        }
      } catch (err) {
        toast('❌ 保存失败: ' + err.message);
      }
    },

    updateSaveStatus() {
      const btn = $id('btn-save');
      if (this._isDirty) {
        btn.classList.add('dirty');
        btn.title = '保存 (Ctrl+S) • 有未保存修改';
      } else {
        btn.classList.remove('dirty');
        btn.title = '保存 (Ctrl+S)';
      }
    },

    async refreshCurrentFile() {
      if (!state.currentFile) return;
      await this.openFile(state.currentFile.path, state.currentFile.name);
      $id('editor-filename').textContent += ' ✨';
      setTimeout(() => {
        if (state.currentFile) $id('editor-filename').textContent = state.currentFile.name;
      }, 1500);
    },

    showOverview() {
      state.editorView = 'overview';
      state.currentFile = null;
      $$('.etab').forEach(tab => tab.classList.remove('active'));
      $$('.asset-module-btn').forEach(tab => tab.classList.remove('active'));
      $id('app')?.classList.remove('graph-focused');
      MemoryEditor.hideWorkspace();
      this.hideAssetDirectory();
      WorkspaceDock.empty();
      const bench = $id('story-workbench');
      if (bench) bench.classList.add('hidden');
      const preview = $id('preview-content');
      if (preview) {
        preview.classList.add('hidden');
        preview.innerHTML = '';
        preview.textContent = '';
      }
      const placeholder = $id('editor-placeholder');
      if (placeholder) placeholder.classList.remove('hidden');
      const name = $id('editor-filename');
      if (name) name.textContent = '项目资产预览';
      const info = $id('editor-info');
      if (info) info.textContent = state.currentNovel ? '选择左侧资产模块查看内容' : '请选择或导入小说项目';
    },

    switchView(viewName) {
      if (!WorkspaceDock.asset()) return;
      MemoryEditor.hideWorkspace();
      this.hideAssetDirectory();
      state.editorView = viewName;
      $$('.etab').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.view === viewName);
      });
      $$('.asset-module-btn').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.mode === viewName);
      });

      const viewMap = {
        outline: '作品设定',
        plot: '作品设定',
        chapters: '章节正文',
      };

      const novelRoot = state.currentNovel || DEFAULT_CWD;
      const isGraphView = viewName === 'outline' || viewName === 'plot';
      $id('app')?.classList.toggle('graph-focused', isGraphView);
      if (isGraphView) {
        $id('app')?.classList.remove('memory-focused');
        this.showWorkbench(viewName);
        FileTree.load(novelRoot);
        return;
      }

      this.hideWorkbench();
      const subDir = viewMap[viewName];
      if (subDir) {
        const newPath = novelRoot + '/' + subDir;
        FileTree.load(newPath).then(() => {
          setTimeout(() => {
            const firstFile = $$('.tree-node[data-isDir="0"]')[0];
            if (firstFile) firstFile.click();
          }, 300);
        });
      } else {
        FileTree.load(novelRoot);
      }
    },

    hideWorkbench() {
      $id('app')?.classList.remove('graph-focused');
      MemoryEditor.hideWorkspace();
      this.hideAssetDirectory();
      const bench = $id('story-workbench');
      if (bench) bench.classList.add('hidden');
      const preview = $id('preview-content');
      if (preview) preview.classList.toggle('hidden', !state.currentFile);
    },

    async showWorkbench(kind) {
      WorkspaceDock.asset();
      MemoryEditor.hideWorkspace();
      this.hideAssetDirectory();
      $id('app')?.classList.toggle('graph-focused', kind === 'outline' || kind === 'plot');
      $id('editor-placeholder').classList.add('hidden');
      $id('preview-content').classList.add('hidden');
      const bench = $id('story-workbench');
      bench.classList.remove('hidden');
      const isOutline = kind === 'outline';
      $id('editor-filename').textContent = isOutline ? '大纲图工作台' : '情节图谱工作台';
      $id('editor-info').textContent = state.currentNovel ? '作品设定/' + this.graphFileName(kind) : '未选择小说项目';
      await this.renderGraph(kind);
    },

    ensureAssetDirectoryPanel() {
      let panel = $id('asset-directory-panel');
      if (!panel) {
        panel = document.createElement('section');
        panel.id = 'asset-directory-panel';
        panel.className = 'asset-directory-panel hidden';
        panel.innerHTML = '<div class="asset-directory-head"><div class="asset-directory-title"><strong>资产目录</strong><span>当前小说文件结构</span></div><div id="asset-directory-actions-slot" class="asset-directory-actions-slot"></div></div><div id="asset-directory-path-slot" class="asset-directory-path-slot"></div><div id="asset-directory-tree-slot" class="asset-directory-tree-slot"></div>';
        $id('editor-body')?.appendChild(panel);
      }
      const actionsSlot = $id('asset-directory-actions-slot');
      const pathSlot = $id('asset-directory-path-slot');
      const treeSlot = $id('asset-directory-tree-slot');
      const toolbar = document.querySelector('.asset-toolbar');
      const path = $id('filetree-path');
      const tree = $id('filetree');
      if (actionsSlot && toolbar && toolbar.parentElement !== actionsSlot) actionsSlot.appendChild(toolbar);
      if (pathSlot && path && path.parentElement !== pathSlot) pathSlot.appendChild(path);
      if (treeSlot && tree && tree.parentElement !== treeSlot) treeSlot.appendChild(tree);
      return panel;
    },

    hideAssetDirectory() {
      const panel = $id('asset-directory-panel');
      if (panel) panel.classList.add('hidden');
    },

    showAssetDirectory() {
      if (!WorkspaceDock.asset()) return;
      MemoryEditor.hideWorkspace();
      $$('.asset-module-btn').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.mode === 'assets');
      });
      $id('app')?.classList.remove('graph-focused');
      $id('story-workbench')?.classList.add('hidden');
      $id('editor-placeholder')?.classList.add('hidden');
      $id('preview-content')?.classList.add('hidden');
      const panel = this.ensureAssetDirectoryPanel();
      panel.classList.remove('hidden');
      const name = $id('editor-filename');
      if (name) name.textContent = '资产目录';
      const info = $id('editor-info');
      if (info) info.textContent = state.currentNovel || DEFAULT_CWD;
      FileTree.load(state.currentNovel || DEFAULT_CWD);
    },

    graphFileName(kind) {
      return kind === 'outline' ? '大纲图.md' : '情节图谱.md';
    },

    graphJsonFileName(kind) {
      return kind === 'outline' ? '大纲图.graph.json' : '情节图谱.graph.json';
    },

    graphFilePath(kind) {
      const novelRoot = state.currentNovel || DEFAULT_CWD;
      return novelRoot + '/作品设定/' + this.graphFileName(kind);
    },

    graphNodeTypes() {
      return {
        event: '事件',
        character: '人物',
        location: '地点',
        hook: '伏笔',
        emotion: '情绪',
        conflict: '冲突',
        note: '备注',
      };
    },

    graphEdgeTypes() {
      return {
        relates: '相关',
        causes: '推动',
        blocks: '阻碍',
        foreshadows: '伏笔',
        reveals: '揭示',
        parallels: '并行',
        conflicts: '冲突',
      };
    },

    setGraphTool(tool = 'select') {
      const next = tool === 'link' ? 'link' : 'select';
      this._graphTool = next;
      this._linkSourceId = '';
      this.syncGraphToolButtons();
      if (this._graphCy) this._graphCy.nodes().removeClass('link-source');
      toast(next === 'link' ? '连线模式：依次点击两个节点' : '选择模式：点击节点编辑，拖动调整位置');
    },

    syncGraphToolButtons() {
      $$('.graph-tool-btn[data-graph-tool]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.graphTool === this._graphTool);
      });
      const hint = $id('graph-tool-hint');
      if (hint) {
        hint.textContent = this._graphTool === 'link'
          ? (this._linkSourceId ? '已选起点，再点目标节点完成连线。' : '点击一个节点作为连线起点。')
          : '选择节点编辑，拖动节点调整位置。';
      }
      const canvas = $id('graph-canvas');
      if (canvas) canvas.dataset.graphTool = this._graphTool;
    },

    normalizeGraphCharacters(value) {
      return uniqueStrings(String(value || '')
        .split(/[,\n，、;；]/)
        .map(item => item.trim())
        .filter(Boolean));
    },

    normalizeGraphNode(node, index) {
      const body = String(node.body || node.title || '').trim();
      const title = String(node.title || body || ('节点 ' + (index + 1))).trim();
      const typeMap = this.graphNodeTypes();
      const type = typeMap[node.type] ? node.type : 'event';
      const characterIds = Array.isArray(node.character_ids) ? node.character_ids : (Array.isArray(node.characters) ? node.characters : []);
      return {
        id: node.id || ('node_' + (index + 1)),
        index,
        type,
        shape: node.shape || 'round-rectangle',
        color: /^#[0-9a-f]{6}$/i.test(String(node.color || '')) ? node.color : '',
        title: title.slice(0, 60),
        body,
        line: Number.isInteger(node.line) ? node.line : index + 2,
        x: Number(node.x) || 80 + index * 150,
        y: Number(node.y) || 80,
        character_ids: uniqueStrings(characterIds.map(item => String(item || '').trim()).filter(Boolean)).slice(0, 12),
      };
    },

    normalizeGraphEdge(edge, index) {
      const from = String(edge.from || edge.source || '').trim();
      const to = String(edge.to || edge.target || '').trim();
      const typeMap = this.graphEdgeTypes();
      const type = typeMap[edge.type] ? edge.type : 'relates';
      return {
        id: edge.id || ('edge_' + (index + 1)),
        from,
        to,
        source: from,
        target: to,
        type,
        label: String(edge.label || '').trim(),
      };
    },

    defaultGraphContent(kind) {
      return kind === 'outline'
        ? '# 大纲图\n\n- 开局钩子\n- 主线推进\n- 关键转折\n- 阶段高潮\n'
        : '# 情节图谱\n\n- 当前冲突\n- 人物目标\n- 伏笔埋设\n- 回收点\n';
    },

    async loadGraphFile(kind) {
      const filePath = this.graphFilePath(kind);
      this._graphPath = filePath;
      this._graphJsonPath = filePath.replace(/\.md$/i, '.graph.json');
      if (state.currentNovel) {
        try {
          const params = new URLSearchParams({ kind, novelPath: state.currentNovel });
          const res = await fetch('/api/story-graph?' + params.toString());
          const data = await res.json();
          if (data.ok && data.graph) {
            this._graphData = data.graph;
            this._graphContent = this.graphToMarkdown(data.graph);
            this._graphPath = data.markdown || filePath;
            this._graphJsonPath = data.source || this._graphJsonPath;
            return this._graphContent;
          }
        } catch (err) {
          console.warn('[Editor] story graph api failed, fallback to markdown:', err);
        }
      }
      try {
        const res = await fetch('/api/read?path=' + encodeURIComponent(filePath));
        const data = await res.json();
        if (res.ok && typeof data.content === 'string') {
          this._graphContent = data.content;
          this._graphData = this.markdownToGraph(data.content, kind);
          return data.content;
        }
      } catch (err) {
        console.warn('[Editor] graph read failed:', err);
      }
      this._graphContent = this.defaultGraphContent(kind);
      this._graphData = this.markdownToGraph(this._graphContent, kind);
      return this._graphContent;
    },

    cleanGraphLine(line) {
      return String(line || '')
        .replace(/^\s{0,3}#{1,6}\s*/, '')
        .replace(/^\s*[-*+]\s+/, '')
        .replace(/^\s*\d+[.、)]\s+/, '')
        .replace(/^\s*>\s*/, '')
        .trim();
    },

    parseGraphNodes(content, kind) {
      const title = kind === 'outline' ? '大纲图' : '情节图谱';
      const lines = String(content || '').split(/\r?\n/);
      const nodes = [];
      let inFence = false;
      lines.forEach((line, index) => {
        if (line.trim().startsWith('```')) { inFence = !inFence; return; }
        if (inFence) return;
        const clean = this.cleanGraphLine(line);
        if (!clean || clean === title) return;
        if (!/^\s*(#{1,6}\s+|[-*+]\s+|\d+[.、)]\s+|>\s*)/.test(line) && clean.length > 80) return;
        nodes.push({ index, title: clean.slice(0, 28), body: clean });
      });
      if (nodes.length === 0) {
        return this.parseGraphNodes(this.defaultGraphContent(kind), kind);
      }
      return nodes.slice(0, 36);
    },

    markdownToGraph(content, kind) {
      const title = kind === 'outline' ? '大纲图' : '情节图谱';
      const nodes = this.parseGraphNodes(content, kind).map((node, index) => ({
        id: 'node_' + (index + 1),
        type: 'event',
        title: node.title,
        body: node.body,
        line: node.index,
        x: 80 + index * 150,
        y: 80,
        character_ids: [],
      }));
      const edges = nodes.slice(1).map((node, index) => ({
        id: 'edge_' + (index + 1),
        from: nodes[index].id,
        to: node.id,
        source: nodes[index].id,
        target: node.id,
        type: 'causes',
        label: '',
      }));
      return { schema_version: 1, kind, title, nodes, edges, updated_at: new Date().toISOString() };
    },

    graphToMarkdown(graph) {
      const title = graph.title || (graph.kind === 'plot' ? '情节图谱' : '大纲图');
      const lines = ['# ' + title, ''];
      (graph.nodes || []).forEach(node => {
        const text = String(node.body || node.title || '').trim();
        if (text) lines.push('- ' + text);
      });
      if (graph.edges && graph.edges.length) {
        lines.push('', '## 连线');
        graph.edges.forEach(edge => {
          const fromId = edge.from || edge.source;
          const toId = edge.to || edge.target;
          const from = (graph.nodes || []).find(node => node.id === fromId)?.title || fromId;
          const to = (graph.nodes || []).find(node => node.id === toId)?.title || toId;
          lines.push('- ' + from + ' -> ' + to + (edge.label ? '：' + edge.label : ''));
        });
      }
      return lines.join('\n') + '\n';
    },

    renderGraphEdges(nodes, edges) {
      const byId = new Map(nodes.map(node => [node.id, node]));
      const typeMap = this.graphEdgeTypes();
      const lines = (edges || []).map((edge, index) => {
        const item = this.normalizeGraphEdge(edge, index);
        const from = byId.get(item.from);
        const to = byId.get(item.to);
        if (!from || !to) return '';
        const x1 = (Number(from.x) || 80) + 56;
        const y1 = (Number(from.y) || 80) + 36;
        const x2 = (Number(to.x) || 80) + 56;
        const y2 = (Number(to.y) || 80) + 36;
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2;
        const label = item.label || '';
        return '<g class="graph-edge graph-edge-' + esc(item.type) + '" data-edge-id="' + esc(item.id) + '" data-edge-index="' + index + '">' +
          '<line class="graph-edge-hit" x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '"></line>' +
          '<line class="graph-edge-line" x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '"></line>' +
          (label ? '<text x="' + mx + '" y="' + (my - 6) + '">' + esc(label) + '</text>' : '') +
        '</g>';
      }).join('');
      return '<svg class="graph-edges" aria-label="图谱连线">' + lines + '</svg>';
    },

    graphCanvasElements(nodes, edges) {
      const validIds = new Set(nodes.map(node => node.id));
      const typeMap = this.graphNodeTypes();
      const edgeMap = this.graphEdgeTypes();
      return [
        ...nodes.map((node, index) => {
          const chars = (node.character_ids || node.characters || []).join('、');
          return {
            group: 'nodes',
            data: {
              id: node.id,
              index,
              title: node.title,
              body: node.body,
              type: node.type || 'event',
              shape: node.shape || 'round-rectangle',
              color: node.color || '',
              typeLabel: typeMap[node.type] || '事件',
              characters: chars,
              meta: (typeMap[node.type] || '事件') + (chars ? ' · ' + chars : ''),
              number: String(index + 1).padStart(2, '0'),
            },
            position: {
              x: Number(node.x) || 120 + index * 170,
              y: Number(node.y) || 120,
            },
          };
        }),
        ...(edges || [])
          .filter(edge => validIds.has(edge.from) && validIds.has(edge.to))
          .map((edge, index) => ({
            group: 'edges',
            data: {
              id: edge.id || ('edge_' + (index + 1)),
              source: edge.from,
              target: edge.to,
              type: edge.type || 'relates',
              label: edge.label || '',
            },
          })),
      ];
    },

    graphCanvasStyles() {
      const bodyStyle = getComputedStyle(document.body);
      const rootStyle = getComputedStyle(document.documentElement);
      const css = name => bodyStyle.getPropertyValue(name).trim() || rootStyle.getPropertyValue(name).trim();
      const isLight = document.body.dataset.theme === 'light';
      const surface = isLight ? '#fffaf1' : (css('--bg-2') || '#171f1c');
      const baseText = css('--text') || '#d7ded6';
      const dimText = css('--text-dim') || '#8b949e';
      const border = css('--border') || '#30363d';
      const accent = css('--accent') || '#c7a04a';
      const edgeColor = isLight ? '#8f7c5b' : dimText;
      const fontFamily = css('--font-ui') || 'Microsoft YaHei UI, sans-serif';
      return [
        {
          selector: 'node',
          style: {
            'shape': 'data(shape)',
            'width': 118,
            'height': 62,
            'background-color': 'data(color)',
            'border-width': 1.2,
            'border-color': border,
            'label': 'data(title)',
            'color': baseText,
            'font-family': fontFamily,
            'font-size': 12,
            'font-weight': 600,
            'text-wrap': 'wrap',
            'text-max-width': 96,
            'text-valign': 'center',
            'text-halign': 'center',
            'padding': 8,
            'overlay-opacity': 0,
            'transition-property': 'background-color, border-color, line-color, target-arrow-color',
            'transition-duration': 120,
          },
        },
        { selector: 'node[color = ""]', style: { 'background-color': surface } },
        { selector: 'node[type = "character"]', style: { 'border-color': '#3fb950' } },
        { selector: 'node[type = "location"]', style: { 'border-color': '#d29922' } },
        { selector: 'node[type = "hook"]', style: { 'border-color': '#f85149' } },
        { selector: 'node[type = "emotion"]', style: { 'border-color': '#d58a86' } },
        { selector: 'node[type = "conflict"]', style: { 'border-color': '#ff7b72' } },
        { selector: 'node.link-source', style: { 'border-color': accent, 'border-width': 4, 'shadow-blur': 18, 'shadow-color': accent, 'shadow-opacity': 0.36 } },
        {
          selector: 'node:selected',
          style: {
            'border-color': accent,
            'border-width': 3,
            'background-color': css('--accent-soft') || '#2a2418',
          },
        },
        {
          selector: 'edge',
          style: {
            'width': 1.8,
            'line-color': edgeColor,
            'target-arrow-shape': 'triangle',
            'target-arrow-color': edgeColor,
            'curve-style': 'bezier',
            'label': 'data(label)',
            'font-size': 10,
            'font-family': fontFamily,
            'color': edgeColor,
            'text-background-color': css('--bg-base') || '#0d1117',
            'text-background-opacity': 0.86,
            'text-background-padding': 3,
          },
        },
        { selector: 'edge[type = "causes"]', style: { 'line-color': '#3fb950', 'target-arrow-color': '#3fb950' } },
        { selector: 'edge[type = "blocks"], edge[type = "conflicts"]', style: { 'line-color': '#f85149', 'target-arrow-color': '#f85149' } },
        { selector: 'edge[type = "foreshadows"]', style: { 'line-color': '#d29922', 'target-arrow-color': '#d29922' } },
        { selector: 'edge[type = "reveals"]', style: { 'line-color': '#66b6a8', 'target-arrow-color': '#66b6a8' } },
        { selector: 'edge:selected', style: { 'width': 3.4, 'line-color': accent, 'target-arrow-color': accent } },
      ];
    },

    renderGraphFallback(canvas, kind, title, nodes, edges) {
      const typeMap = this.graphNodeTypes();
      const nodeHtml = nodes.map((node, index) => {
        const chars = (node.character_ids || node.characters || []).join('、');
        return '<button class="graph-node graph-node-' + esc(node.type || 'event') + ' graph-shape-' + esc(node.shape || 'round-rectangle') + '" type="button" draggable="false" data-node-index="' + index + '" data-node-id="' + esc(node.id || '') + '" data-node-title="' + esc(node.title) + '" data-node-body="' + esc(node.body) + '" data-node-type="' + esc(node.type || 'event') + '" data-node-shape="' + esc(node.shape || 'round-rectangle') + '" data-node-color="' + esc(node.color || '') + '" data-node-characters="' + esc(chars) + '" style="--i:' + index + ';left:' + (Number(node.x) || 80) + 'px;top:' + (Number(node.y) || 80) + 'px;' + (node.color ? 'background:' + esc(node.color) + ';' : '') + '">'
          + '<span class="node-index">' + String(index + 1).padStart(2, '0') + '</span>'
          + '<strong>' + esc(node.title) + '</strong>'
          + '<em>' + esc(typeMap[node.type] || '事件') + (chars ? ' · ' + esc(chars) : '') + '</em>'
          + '</button>';
      }).join('');
      canvas.innerHTML = '<div class="graph-board" data-graph-kind="' + kind + '">'
        + '<div class="graph-title">' + title + ' · ' + esc(this.graphJsonFileName(kind)) + '</div>'
        + this.renderGraphEdges(nodes, edges)
        + '<div class="graph-lane">' + nodeHtml + '</div>'
        + '</div>';
    },

    graphNodeById(nodeId) {
      const nodes = Array.isArray(this._graphData?.nodes) ? this._graphData.nodes : [];
      const index = nodes.findIndex(node => String(node.id || '') === String(nodeId || ''));
      if (index < 0) return null;
      return { node: this.normalizeGraphNode(nodes[index], index), index };
    },

    handleGraphNodePick(data = {}) {
      const nodeId = data.id || data.nodeId;
      const found = this.graphNodeById(nodeId);
      if (!found) return;
      if (this._graphTool === 'link') {
        this.handleGraphLinkPick(found.node);
        return;
      }
      this.selectGraphNode(found.node.title, found.node.body, found.index, found.node.type, (found.node.character_ids || []).join('、'), found.node.id, found.node.shape, found.node.color);
    },

    async handleGraphLinkPick(node) {
      if (!node || !node.id) return;
      if (!this._linkSourceId) {
        this._linkSourceId = node.id;
        $$('.graph-node').forEach(el => el.classList.toggle('link-source', el.dataset.nodeId === node.id));
        if (this._graphCy) {
          this._graphCy.nodes().removeClass('link-source');
          this._graphCy.getElementById(node.id).addClass('link-source');
        }
        this.syncGraphToolButtons();
        return;
      }
      if (this._linkSourceId === node.id) {
        this._linkSourceId = '';
        $$('.graph-node').forEach(el => el.classList.remove('link-source'));
        if (this._graphCy) this._graphCy.nodes().removeClass('link-source');
        this.syncGraphToolButtons();
        return;
      }
      const sourceId = this._linkSourceId;
      this._linkSourceId = '';
      await this.addGraphEdgeByNodeIds(sourceId, node.id);
      this.syncGraphToolButtons();
    },

    async addGraphEdgeByNodeIds(sourceId, targetId, type = null, label = '') {
      if (!this._graphData || !Array.isArray(this._graphData.nodes)) return false;
      const nodes = this._graphData.nodes.map((node, index) => this.normalizeGraphNode(node, index));
      const source = nodes.find(node => node.id === sourceId);
      const target = nodes.find(node => node.id === targetId);
      if (!source || !target) { toast('连线节点不存在'); return false; }
      const nextType = type || $id('graph-edge-type')?.value || 'relates';
      const nextLabel = label || ($id('graph-edge-label')?.value || '').trim();
      const edges = (this._graphData.edges || []).map((edge, edgeIndex) => this.normalizeGraphEdge(edge, edgeIndex));
      const exists = edges.some(edge => edge.from === source.id && edge.to === target.id && edge.type === nextType && edge.label === nextLabel);
      if (exists) { toast('这条连线已存在'); return false; }
      const graph = {
        ...this._graphData,
        edges: [...edges, {
          id: 'edge_' + uid(),
          from: source.id,
          to: target.id,
          source: source.id,
          target: target.id,
          type: nextType,
          label: nextLabel,
        }],
      };
      const saved = await this.saveGraphData(graph, false);
      if (!saved) return false;
      await this.renderGraph(state.editorView);
      this.selectGraphNode(source.title, source.body, source.index ?? nodes.indexOf(source), source.type, (source.character_ids || []).join('、'), source.id, source.shape, source.color);
      toast('已新增连线');
      return true;
    },

    renderGraphCanvas(canvas, kind, title, nodes, edges) {
      if (!window.cytoscape || window.__noCytoscape) {
        this._graphCy = null;
        this.renderGraphFallback(canvas, kind, title, nodes, edges);
        return false;
      }
      canvas.innerHTML = '<div class="graph-cy-shell">'
        + '<div class="graph-cy-title">' + esc(title) + ' · ' + esc(this.graphJsonFileName(kind)) + '</div>'
        + '<div class="graph-cy-hint">点击节点编辑，拖动节点调整位置。</div>'
        + '<div class="graph-cy" id="graph-cy"></div>'
        + '</div>';
      const cy = window.cytoscape({
        container: $id('graph-cy'),
        elements: this.graphCanvasElements(nodes, edges),
        style: this.graphCanvasStyles(),
        layout: { name: 'preset', fit: true, padding: 70 },
        minZoom: 0.3,
        maxZoom: 2.4,
      });
      this._graphCy = cy;
      cy.on('tap', 'node', (event) => {
        const node = event.target;
        const data = node.data();
        this.handleGraphNodePick(data);
      });
      cy.on('tap', 'edge', (event) => {
        const edge = event.target;
        const id = edge.id();
        const index = (this._graphData?.edges || []).findIndex(item => String(item.id || '') === String(id));
        this.selectGraphEdge(index);
      });
      cy.on('dragfree', 'node', (event) => {
        if (!this._graphData || !Array.isArray(this._graphData.nodes)) return;
        const node = event.target;
        const data = node.data();
        const index = Number(data.index);
        if (!Number.isInteger(index) || !this._graphData.nodes[index]) return;
        const pos = node.position();
        this._graphData.nodes[index] = {
          ...this._graphData.nodes[index],
          x: Math.round(pos.x),
          y: Math.round(pos.y),
        };
        this.saveGraphData(this._graphData, true);
      });
      requestAnimationFrame(() => {
        cy.resize();
        cy.fit(undefined, 70);
      });
      return true;
    },

    async renderGraph(kind) {
      const canvas = $id('graph-canvas');
      const title = kind === 'outline' ? '大纲图' : '情节图谱';
      canvas.innerHTML = '<div class="graph-empty"><div class="graph-empty-icon">⏳</div><div class="graph-empty-title">正在读取' + title + '</div></div>';
      const content = await this.loadGraphFile(kind);
      const nodes = (this._graphData && Array.isArray(this._graphData.nodes))
        ? this._graphData.nodes.map((node, index) => ({ ...this.normalizeGraphNode(node, index), index }))
        : this.parseGraphNodes(content, kind);
      const edges = (this._graphData && Array.isArray(this._graphData.edges))
        ? this._graphData.edges.map((edge, index) => this.normalizeGraphEdge(edge, index))
        : [];
      this.renderGraphCanvas(canvas, kind, title, nodes, edges);
      $id('graph-review-bar').classList.add('hidden');
      $$('.graph-node').forEach(node => node.classList.remove('selected'));
      this._linkSourceId = '';
      this._selectedEdgeIndex = -1;
      this.syncGraphToolButtons();
    },

    replaceGraphLine(original, nextText) {
      const line = String(original || '');
      const match = line.match(/^(\s*(?:#{1,6}\s*|[-*+]\s+|\d+[.、)]\s+|>\s*)?)(.*)$/);
      const prefix = match ? match[1] : '';
      return prefix + String(nextText || '').trim();
    },

    async saveSelectedGraphNode() {
      const index = Number($id('graph-node-editor').dataset.nodeIndex);
      if (!Number.isInteger(index) || index < 0) { toast('先选中一个图谱节点'); return false; }
      const nextBody = $id('graph-node-editor').value.trim();
      if (!nextBody) { toast('节点内容不能为空'); return false; }
      if (this._graphData && Array.isArray(this._graphData.nodes)) {
        const nextType = $id('graph-node-type')?.value || 'event';
        const nextShape = $id('graph-node-shape')?.value || 'round-rectangle';
        const nextColor = $id('graph-node-color')?.value || '';
        const nextCharacters = this.normalizeGraphCharacters($id('graph-node-characters')?.value || '');
        const graph = {
          ...this._graphData,
          nodes: this._graphData.nodes.map((node, nodeIndex) => nodeIndex === index ? {
            ...node,
            type: nextType,
            shape: nextShape,
            color: /^#[0-9a-f]{6}$/i.test(nextColor) ? nextColor : '',
            title: nextBody.slice(0, 60),
            body: nextBody,
            character_ids: nextCharacters,
            characters: nextCharacters,
          } : node),
        };
        const saved = await this.saveGraphData(graph, false);
        if (saved) {
          await this.renderGraph(state.editorView);
          toast('✅ 图谱节点已保存');
          return true;
        }
        return false;
      }
      const lines = String(this._graphContent || '').split(/\r?\n/);
      while (lines.length <= index) lines.push('');
      lines[index] = this.replaceGraphLine(lines[index], nextBody);
      const nextContent = lines.join('\n');
      try {
        const res = await fetch('/api/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: this._graphPath, content: nextContent }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '保存失败');
        this._graphContent = nextContent;
        await this.renderGraph(state.editorView);
        toast('✅ 图谱节点已保存');
        return true;
      } catch (err) {
        toast('❌ 图谱保存失败: ' + err.message);
        return false;
      }
    },

    async addGraphNode() {
      if (!state.currentNovel) { toast('请先选择小说项目'); return false; }
      const kind = state.editorView === 'plot' ? 'plot' : 'outline';
      const title = kind === 'plot' ? '情节图谱' : '大纲图';
      const graph = this._graphData || {
        schema_version: 1,
        kind,
        title,
        nodes: [],
        edges: [],
      };
      const nodes = Array.isArray(graph.nodes)
        ? graph.nodes.map((node, index) => this.normalizeGraphNode(node, index))
        : [];
      const edges = Array.isArray(graph.edges)
        ? graph.edges.map((edge, index) => this.normalizeGraphEdge(edge, index))
        : [];
      const extent = this._graphCy ? this._graphCy.extent() : null;
      const fallbackX = 130 + (nodes.length % 5) * 170;
      const fallbackY = 120 + Math.floor(nodes.length / 5) * 116;
      const nextColor = $id('graph-node-color')?.value || '';
      const nextNode = {
        id: 'node_' + uid(),
        type: $id('graph-node-type')?.value || 'event',
        shape: $id('graph-node-shape')?.value || 'round-rectangle',
        color: /^#[0-9a-f]{6}$/i.test(nextColor) ? nextColor : '',
        title: '新节点',
        body: '新节点',
        x: extent ? Math.round((extent.x1 + extent.x2) / 2) : fallbackX,
        y: extent ? Math.round((extent.y1 + extent.y2) / 2) : fallbackY,
        character_ids: this.normalizeGraphCharacters($id('graph-node-characters')?.value || ''),
      };
      const nextGraph = {
        ...graph,
        schema_version: graph.schema_version || 1,
        kind: graph.kind || kind,
        title: graph.title || title,
        nodes: [...nodes, nextNode],
        edges,
        updated_at: new Date().toISOString(),
      };
      const saved = await this.saveGraphData(nextGraph, false);
      if (!saved) return false;
      await this.renderGraph(kind);
      const index = nextGraph.nodes.length - 1;
      this.selectGraphNode(nextNode.title, nextNode.body, index, nextNode.type, (nextNode.character_ids || []).join('、'), nextNode.id, nextNode.shape, nextNode.color);
      toast('✅ 已新增图谱节点');
      return true;
    },

    async deleteSelectedGraphNode() {
      const index = this.selectedGraphNodeIndex();
      if (index < 0 || !this._graphData || !Array.isArray(this._graphData.nodes)) {
        toast('先选中一个图谱节点');
        return false;
      }
      const node = this.normalizeGraphNode(this._graphData.nodes[index], index);
      if (!confirm(`删除节点「${node.title}」？相关连线也会一起移除。`)) return false;
      const nodes = this._graphData.nodes.filter((_, nodeIndex) => nodeIndex !== index);
      const edges = (this._graphData.edges || []).filter(edge => {
        const item = this.normalizeGraphEdge(edge, 0);
        return item.from !== node.id && item.to !== node.id;
      });
      const graph = { ...this._graphData, nodes, edges };
      const saved = await this.saveGraphData(graph, false);
      if (!saved) return false;
      await this.renderGraph(state.editorView);
      toast('已删除节点');
      return true;
    },

    async saveGraphData(graph = this._graphData, silent = false) {
      if (!graph || !state.currentNovel) return false;
      try {
        const res = await fetch('/api/story-graph', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ novelPath: state.currentNovel || null, kind: state.editorView, graph }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '保存失败');
        this._graphData = data.graph;
        this._graphContent = this.graphToMarkdown(data.graph);
        this._graphPath = data.markdown || this._graphPath;
        this._graphJsonPath = data.source || this._graphJsonPath;
        if (!silent) toast('✅ 图谱已保存');
        return true;
      } catch (err) {
        if (!silent) toast('❌ 图谱保存失败: ' + err.message);
        else console.warn('[Editor] graph autosave failed:', err);
        return false;
      }
    },

    selectedGraphNodeIndex() {
      const index = Number($id('graph-node-editor')?.dataset.nodeIndex);
      return Number.isInteger(index) && index >= 0 ? index : -1;
    },

    selectGraphEdge(edgeIndex) {
      if (!Number.isInteger(edgeIndex) || edgeIndex < 0 || !this._graphData || !Array.isArray(this._graphData.edges)) return;
      const edge = this.normalizeGraphEdge(this._graphData.edges[edgeIndex], edgeIndex);
      const nodes = this._graphData.nodes.map((node, index) => this.normalizeGraphNode(node, index));
      const sourceIndex = nodes.findIndex(node => node.id === edge.from);
      const target = nodes.find(node => node.id === edge.to);
      if (sourceIndex < 0) return;
      const source = nodes[sourceIndex];
      this.selectGraphNode(source.title, source.body, sourceIndex, source.type, (source.character_ids || []).join('、'), source.id, source.shape, source.color);
      this._selectedEdgeIndex = edgeIndex;
      const title = $id('graph-inspector-title');
      if (title) title.textContent = '连线：' + source.title + ' → ' + (target?.title || edge.to);
      const targetEl = $id('graph-edge-target');
      if (targetEl) targetEl.value = edge.to;
      const typeEl = $id('graph-edge-type');
      if (typeEl) typeEl.value = edge.type || 'relates';
      const labelEl = $id('graph-edge-label');
      if (labelEl) labelEl.value = edge.label || '';
      $$('.graph-edge').forEach(el => el.classList.toggle('selected', Number(el.dataset.edgeIndex) === edgeIndex));
      if (this._graphCy) {
        this._graphCy.edges().unselect();
        const cyEdge = this._graphCy.getElementById(edge.id);
        if (cyEdge && cyEdge.length) cyEdge.select();
      }
    },

    renderEdgeInspector(index = this.selectedGraphNodeIndex()) {
      const targetEl = $id('graph-edge-target');
      const listEl = $id('graph-edge-list');
      if (!targetEl || !listEl || !this._graphData || !Array.isArray(this._graphData.nodes)) return;
      const nodes = this._graphData.nodes.map((node, nodeIndex) => this.normalizeGraphNode(node, nodeIndex));
      const current = nodes[index];
      if (!current) {
        targetEl.innerHTML = '';
        listEl.innerHTML = '<div class="graph-edge-empty">先选中节点</div>';
        return;
      }
      targetEl.innerHTML = nodes
        .filter(node => node.id !== current.id)
        .map(node => '<option value="' + esc(node.id) + '">' + esc(node.title || node.id) + '</option>')
        .join('');
      const edges = (this._graphData.edges || [])
        .map((edge, edgeIndex) => ({ ...this.normalizeGraphEdge(edge, edgeIndex), edgeIndex }))
        .filter(edge => edge.from === current.id || edge.to === current.id);
      const typeMap = this.graphEdgeTypes();
      listEl.innerHTML = edges.length ? edges.map(edge => {
        const otherId = edge.from === current.id ? edge.to : edge.from;
        const other = nodes.find(node => node.id === otherId);
        const direction = edge.from === current.id ? '→' : '←';
        const label = edge.label || typeMap[edge.type] || '相关';
        return '<div class="graph-edge-chip">' +
          '<span>' + direction + ' ' + esc(other?.title || otherId) + ' · ' + esc(label) + '</span>' +
          '<button type="button" data-graph-edge-delete="' + edge.edgeIndex + '">删除</button>' +
        '</div>';
      }).join('') : '<div class="graph-edge-empty">暂无连线</div>';
      listEl.querySelectorAll('[data-graph-edge-delete]').forEach(btn => {
        btn.onclick = () => this.deleteGraphEdge(Number(btn.dataset.graphEdgeDelete));
      });
    },

    async addGraphEdge() {
      const index = this.selectedGraphNodeIndex();
      if (index < 0 || !this._graphData || !Array.isArray(this._graphData.nodes)) { toast('先选中一个图谱节点'); return false; }
      const source = this.normalizeGraphNode(this._graphData.nodes[index], index);
      const targetId = $id('graph-edge-target')?.value || '';
      if (!targetId) { toast('请选择连线目标'); return false; }
      const type = $id('graph-edge-type')?.value || 'relates';
      const label = ($id('graph-edge-label')?.value || '').trim();
      const saved = await this.addGraphEdgeByNodeIds(source.id, targetId, type, label);
      if (!saved) return false;
      const labelEl = $id('graph-edge-label');
      if (labelEl) labelEl.value = '';
      return true;
    },

    async deleteGraphEdge(edgeIndex) {
      if (!this._graphData || !Array.isArray(this._graphData.edges)) return false;
      const index = this.selectedGraphNodeIndex();
      const graph = {
        ...this._graphData,
        edges: this._graphData.edges.filter((_, idx) => idx !== edgeIndex),
      };
      const saved = await this.saveGraphData(graph, false);
      if (!saved) return false;
      await this.renderGraph(state.editorView);
      if (index >= 0 && graph.nodes[index]) {
        const node = this.normalizeGraphNode(graph.nodes[index], index);
        this.selectGraphNode(node.title, node.body, index, node.type, (node.character_ids || []).join('、'), node.id, node.shape, node.color);
      }
      toast('已删除连线');
      return true;
    },

    buildGraphPatch(before, prompt) {
      const rawPrompt = String(prompt || '').trim();
      let after = String(before || '').trim();
      const summary = [];
      const replaceMatch = rawPrompt.match(/(?:改成|修改为|替换为|变成)[:：\\s]*(.+)$/);
      const appendMatch = rawPrompt.match(/(?:追加|补充|增加)[:：\\s]*(.+)$/);
      const prependMatch = rawPrompt.match(/(?:前置|放到前面|开头加)[:：\\s]*(.+)$/);
      if (replaceMatch && replaceMatch[1]) {
        after = replaceMatch[1].trim();
        summary.push('替换节点正文');
      } else if (appendMatch && appendMatch[1]) {
        after = [after, appendMatch[1].trim()].filter(Boolean).join('；');
        summary.push('追加节点信息');
      } else if (prependMatch && prependMatch[1]) {
        after = [prependMatch[1].trim(), after].filter(Boolean).join('；');
        summary.push('前置节点信息');
      } else if (rawPrompt) {
        after = [after, '调整要求：' + rawPrompt].filter(Boolean).join('\n');
        summary.push('将修改要求并入节点，应用前可手动编辑');
      }

      const typeNames = this.graphNodeTypes();
      Object.entries(typeNames).forEach(([key, label]) => {
        if (rawPrompt.includes('类型') && rawPrompt.includes(label)) {
          const typeEl = $id('graph-node-type');
          if (typeEl) typeEl.value = key;
          summary.push('调整节点类型为' + label);
        }
      });
      const characterMatch = rawPrompt.match(/(?:关联人物|人物)[:：\\s]*([^，。；;\\n]+)/);
      if (characterMatch && characterMatch[1]) {
        const charEl = $id('graph-node-characters');
        if (charEl) charEl.value = characterMatch[1].trim();
        summary.push('更新关联人物');
      }
      return {
        before: String(before || ''),
        after,
        summary: summary.join('；') || '生成可审阅修改',
        prompt: rawPrompt,
      };
    },

    previewGraphPatch() {
      const index = this.selectedGraphNodeIndex();
      if (index < 0) { toast('先选中一个图谱节点'); return; }
      const prompt = $id('graph-ai-prompt')?.value.trim() || '';
      if (!prompt) { toast('请输入修改要求'); return; }
      const before = $id('graph-node-editor')?.value || '';
      const patch = this.buildGraphPatch(before, prompt);
      this._pendingGraphPatch = { ...patch, index };
      const box = $id('graph-patch-preview');
      if (!box) return;
      $id('graph-patch-summary').textContent = patch.summary;
      $id('graph-patch-before').textContent = patch.before;
      $id('graph-patch-after').value = patch.after;
      box.classList.remove('hidden');
      toast('已生成修改预览，可编辑后应用');
    },

    cancelGraphPatch() {
      this._pendingGraphPatch = null;
      const box = $id('graph-patch-preview');
      if (box) box.classList.add('hidden');
    },

    async applyGraphPatch() {
      const patch = this._pendingGraphPatch;
      const index = this.selectedGraphNodeIndex();
      if (!patch || patch.index !== index) { toast('没有可应用的修改预览'); return false; }
      const after = ($id('graph-patch-after')?.value || '').trim();
      if (!after) { toast('建议内容不能为空'); return false; }
      const editor = $id('graph-node-editor');
      if (editor) editor.value = after;
      const saved = await this.saveSelectedGraphNode();
      if (!saved) return false;
      this.cancelGraphPatch();
      if (this._graphData?.nodes?.[index]) {
        const node = this.normalizeGraphNode(this._graphData.nodes[index], index);
      this.selectGraphNode(node.title, node.body, index, node.type, (node.character_ids || []).join('、'), node.id, node.shape, node.color);
      }
      toast('✅ 已应用图谱修改');
      return true;
    },

    async exportDrawio() {
      if (!state.currentNovel) { toast('请先选择小说项目'); return; }
      const graph = this._graphData || null;
      try {
        const res = await fetch('/api/story-graph/export-drawio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ novelPath: state.currentNovel, kind: state.editorView, graph }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '导出失败');
        toast('✅ 已导出 draw.io：' + (data.source || data.drawio || ''));
        if (data.source) {
          FileTree.load(dirnameFromPath(data.source));
          Editor.openFile(data.source, basenameFromPath(data.source));
        }
      } catch (err) {
        toast('❌ draw.io 导出失败: ' + err.message);
      }
    },

    async importDrawio() {
      if (!state.currentNovel) { toast('请先选择小说项目'); return; }
      const files = await pickFiles('.drawio,.xml,text/xml,application/xml', false);
      const file = files && files[0];
      if (!file) return;
      try {
        const content = await fileToText(file);
        const res = await fetch('/api/story-graph/import-drawio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ novelPath: state.currentNovel, kind: state.editorView, content }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '导入失败');
        this._graphData = data.graph;
        this._graphContent = this.graphToMarkdown(data.graph);
        this._graphPath = data.markdown || this._graphPath;
        this._graphJsonPath = data.source || this._graphJsonPath;
        await this.renderGraph(state.editorView);
        toast('✅ 已导入 draw.io 图谱');
      } catch (err) {
        toast('❌ draw.io 导入失败: ' + err.message);
      }
    },

    async autoLayoutGraph() {
      if (!this._graphData || !Array.isArray(this._graphData.nodes) || !this._graphData.nodes.length) {
        toast('暂无可整理节点');
        return false;
      }
      const cols = Math.max(2, Math.ceil(Math.sqrt(this._graphData.nodes.length)));
      const gapX = 190;
      const gapY = 130;
      const graph = {
        ...this._graphData,
        nodes: this._graphData.nodes.map((node, index) => ({
          ...node,
          x: 90 + (index % cols) * gapX,
          y: 92 + Math.floor(index / cols) * gapY,
        })),
      };
      const saved = await this.saveGraphData(graph, true);
      if (!saved) return false;
      await this.renderGraph(state.editorView);
      this.fitGraphView();
      toast('已整理图谱布局');
      return true;
    },

    fitGraphView() {
      if (this._graphCy) {
        this._graphCy.resize();
        this._graphCy.fit(undefined, 70);
        return;
      }
      const canvas = $id('graph-canvas');
      if (!canvas) return;
      canvas.scrollTo({ left: 0, top: 0, behavior: 'smooth' });
    },

    beginGraphDrag(e, nodeEl) {
      if (!this._graphData || !Array.isArray(this._graphData.nodes)) return;
      if (this._graphTool === 'link') return;
      if (e.button !== 0) return;
      const index = Number(nodeEl.dataset.nodeIndex);
      if (!Number.isInteger(index) || !this._graphData.nodes[index]) return;
      const canvas = $id('graph-canvas');
      const startX = e.clientX;
      const startY = e.clientY;
      const node = this.normalizeGraphNode(this._graphData.nodes[index], index);
      const originX = Number(node.x) || 80;
      const originY = Number(node.y) || 80;
      let moved = false;
      nodeEl.classList.add('dragging');
      const move = (ev) => {
        const rect = canvas.getBoundingClientRect();
        const nextX = Math.max(12, originX + ev.clientX - startX);
        const nextY = Math.max(48, originY + ev.clientY - startY);
        nodeEl.style.left = nextX + 'px';
        nodeEl.style.top = nextY + 'px';
        moved = moved || Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3;
        if (rect) canvas.scrollLeft += ev.clientX > rect.right - 32 ? 8 : ev.clientX < rect.left + 32 ? -8 : 0;
      };
      const cleanup = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        try {
          if (e.pointerId !== undefined && nodeEl.releasePointerCapture) nodeEl.releasePointerCapture(e.pointerId);
        } catch { /* ignore stale capture */ }
      };
      const up = async () => {
        cleanup();
        nodeEl.classList.remove('dragging');
        if (!moved) return;
        nodeEl.dataset.dragged = '1';
        const nextX = parseInt(nodeEl.style.left, 10) || originX;
        const nextY = parseInt(nodeEl.style.top, 10) || originY;
        this._graphData.nodes[index] = { ...this._graphData.nodes[index], x: nextX, y: nextY };
        await this.saveGraphData(this._graphData, true);
        setTimeout(() => { delete nodeEl.dataset.dragged; }, 0);
      };
      if (e.pointerId !== undefined) {
        try { if (nodeEl.setPointerCapture) nodeEl.setPointerCapture(e.pointerId); } catch { /* ignore capture errors */ }
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
        document.addEventListener('pointercancel', up);
      } else {
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      }
    },

    selectGraphNode(title, body, index, nodeType, characters, nodeId, shape, color) {
      this._selectedEdgeIndex = -1;
      $$('.graph-node').forEach(node => node.classList.toggle('selected', node.dataset.nodeIndex === String(index)));
      $$('.graph-edge').forEach(edge => edge.classList.remove('selected'));
      if (this._graphCy && nodeId) {
        this._graphCy.nodes().unselect();
        const cyNode = this._graphCy.getElementById(nodeId);
        if (cyNode && cyNode.length) cyNode.select();
      }
      $id('graph-inspector-kicker').textContent = state.editorView === 'outline' ? '大纲节点' : '情节节点';
      $id('graph-inspector-title').textContent = title;
      $id('graph-node-editor').value = body;
      $id('graph-node-editor').dataset.nodeIndex = String(index);
      const typeEl = $id('graph-node-type');
      if (typeEl) typeEl.value = this.graphNodeTypes()[nodeType] ? nodeType : 'event';
      const shapeEl = $id('graph-node-shape');
      if (shapeEl) shapeEl.value = shape || 'round-rectangle';
      const colorEl = $id('graph-node-color');
      if (colorEl) colorEl.value = /^#[0-9a-f]{6}$/i.test(String(color || '')) ? color : '#171f1c';
      const charEl = $id('graph-node-characters');
      if (charEl) charEl.value = characters || '';
      this.renderEdgeInspector(Number(index));
      this.cancelGraphPatch();
      $id('graph-ai-prompt').value = '';
      $id('graph-review-bar').classList.remove('hidden');
    },
  };

  // ────────────────────────────────
  // 7b. 人物列表 / 角色灵魂模块
  // ────────────────────────────────
  const CharacterManager = {
    items: [],
    records: [],
    current: null,
    _dirty: false,
    _legacyMode: false,
    _legacyData: {},
    _pendingUpdateDraft: null,
    _pendingUpdateRecord: null,
    materialBindings: [],
    _materialBindingsKey: '',
    graphRefs: [],
    _graphRefsKey: '',

    blank(name = '新人物') {
      return {
        schema_version: 1,
        id: name,
        name,
        aliases: [],
        basic: { age: '', gender: '', identity: '', appearance: '', first_appearance: '' },
        soul: { core_desire: '', core_fear: '', personality: '', bottom_line: '', speech_pattern: '', behavior_pattern: '', emotional_response: '', taboos: [] },
        state: { current_location: '', current_time: '', physical_state: '', emotional_state: '', known_information: [], unknown_information: [], items_carried: [] },
        relationships: {},
        memories: { long_term: [], recent: [], chapter_events: [] },
        continuity: { last_seen_chapter: 0, last_seen_scene: '', last_position: '', open_threads: [] },
        material_preferences: { dialogue_patterns: [], emotion_words: [], description_methods: [] },
      };
    },

    async requestJSON(url, options = {}) {
      const timeoutMs = Number(options.timeoutMs || 30000);
      const fetchOptions = { ...options };
      delete fetchOptions.timeoutMs;
      let timer = null;
      const controller = typeof AbortController !== 'undefined' && !fetchOptions.signal ? new AbortController() : null;
      if (controller && timeoutMs > 0) {
        fetchOptions.signal = controller.signal;
        timer = setTimeout(() => controller.abort(), timeoutMs);
      }
      try {
        const res = await fetch(url, fetchOptions);
        const text = await res.text();
        let data = {};
        if (text.trim()) {
          try {
            data = JSON.parse(text);
          } catch (parseErr) {
            const err = new Error(text.trim() || ('HTTP ' + res.status));
            err.routeMissing = res.status === 404 || /not found/i.test(text);
            throw err;
          }
        }
        if (!res.ok) {
          const err = new Error(data.error || data.detail || ('HTTP ' + res.status));
          err.routeMissing = res.status === 404;
          throw err;
        }
        return data;
      } catch (err) {
        if (err && err.name === 'AbortError') throw new Error('请求超时，请稍后重试或刷新人物列表');
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    isMissingRoute(err) {
      return !!(err && (err.routeMissing || /not found|HTTP 404|Unexpected token/i.test(err.message || '')));
    },

    toArray(value) {
      if (Array.isArray(value)) return value;
      if (!value) return [];
      return String(value).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    },

    toMemoryArray(value) {
      if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? { summary: item } : item).filter(Boolean);
      if (!value) return [];
      return this.toArray(value).map(summary => ({ summary }));
    },

    normalizeRecord(name, raw = {}) {
      const safeName = raw.name || name || '未命名角色';
      const record = this.blank(safeName);
      record.id = raw.id || safeName;
      record.name = safeName;
      record.aliases = this.toArray(raw.aliases);
      record.basic = {
        ...record.basic,
        ...(raw.basic || {}),
        age: raw.age || raw.basic?.age || '',
        gender: raw.gender || raw.basic?.gender || '',
        identity: raw.identity || raw.basic?.identity || '',
        appearance: raw.appearance || raw.basic?.appearance || '',
        first_appearance: raw.first_appearance || raw.basic?.first_appearance || '',
      };
      record.soul = {
        ...record.soul,
        ...(raw.soul || {}),
        core_desire: raw.core_desire || raw.soul?.core_desire || '',
        core_fear: raw.core_fear || raw.soul?.core_fear || '',
        personality: raw.personality || raw.soul?.personality || '',
        bottom_line: raw.bottom_line || raw.soul?.bottom_line || '',
        speech_pattern: raw.speech_pattern || raw.soul?.speech_pattern || '',
        behavior_pattern: raw.behavior_pattern || raw.soul?.behavior_pattern || '',
        emotional_response: raw.emotional_response || raw.stress_response || raw.soul?.emotional_response || '',
        taboos: this.toArray(raw.taboos || raw.soul?.taboos),
      };
      record.state = {
        ...record.state,
        ...(raw.state || {}),
        current_location: raw.current_location || raw.location || raw.state?.current_location || '',
        current_time: raw.current_time || raw.state?.current_time || '',
        physical_state: raw.physical_state || raw.state?.physical_state || '',
        emotional_state: raw.emotional_state || raw.state?.emotional_state || '',
        known_information: this.toArray(raw.known_information || raw.state?.known_information),
        unknown_information: this.toArray(raw.unknown_information || raw.state?.unknown_information),
        items_carried: this.toArray(raw.items_carried || raw.state?.items_carried),
      };
      record.relationships = raw.relationships || {};
      record.memories = {
        ...(record.memories || {}),
        ...(raw.memories || {}),
        recent: this.toMemoryArray(raw.recent_memory || raw.memories?.recent),
        long_term: this.toMemoryArray(raw.long_term_memory || raw.memories?.long_term),
        chapter_events: Array.isArray(raw.memories?.chapter_events) ? raw.memories.chapter_events : [],
      };
      record.continuity = {
        ...record.continuity,
        ...(raw.continuity || {}),
        last_seen_chapter: Number(raw.last_seen_chapter || raw.continuity?.last_seen_chapter || 0) || 0,
        last_seen_scene: raw.last_seen_scene || raw.continuity?.last_seen_scene || '',
        last_position: raw.last_position || raw.continuity?.last_position || '',
        open_threads: this.toArray(raw.open_threads || raw.continuity?.open_threads),
      };
      record.material_preferences = {
        ...record.material_preferences,
        ...(raw.material_preferences || {}),
        dialogue_patterns: this.toArray(raw.dialogue_patterns || raw.material_preferences?.dialogue_patterns),
        emotion_words: this.toArray(raw.emotion_words || raw.material_preferences?.emotion_words),
        description_methods: this.toArray(raw.description_methods || raw.material_preferences?.description_methods),
      };
      return record;
    },

    toItem(record) {
      return {
        id: record.id || record.name,
        name: record.name,
        aliases: record.aliases || [],
        identity: record.basic?.identity || '',
        current_location: record.state?.current_location || '',
        emotional_state: record.state?.emotional_state || '',
        appearance: record.basic?.appearance || '',
        last_seen_chapter: record.continuity?.last_seen_chapter || 0,
      };
    },

    recordToLegacy(record, previous = {}) {
      return {
        ...previous,
        id: record.id || record.name,
        name: record.name,
        aliases: record.aliases || [],
        age: record.basic?.age || '',
        gender: record.basic?.gender || '',
        identity: record.basic?.identity || '',
        appearance: record.basic?.appearance || '',
        first_appearance: record.basic?.first_appearance || '',
        core_desire: record.soul?.core_desire || '',
        core_fear: record.soul?.core_fear || '',
        personality: record.soul?.personality || '',
        bottom_line: record.soul?.bottom_line || '',
        speech_pattern: record.soul?.speech_pattern || '',
        behavior_pattern: record.soul?.behavior_pattern || '',
        emotional_response: record.soul?.emotional_response || '',
        stress_response: record.soul?.emotional_response || '',
        taboos: record.soul?.taboos || [],
        current_location: record.state?.current_location || '',
        current_time: record.state?.current_time || '',
        physical_state: record.state?.physical_state || '',
        emotional_state: record.state?.emotional_state || '',
        known_information: record.state?.known_information || [],
        unknown_information: record.state?.unknown_information || [],
        items_carried: record.state?.items_carried || [],
        recent_memory: this.memoryToText(record.memories?.recent),
        long_term_memory: this.memoryToText(record.memories?.long_term),
        relationships: record.relationships || {},
        basic: record.basic || {},
        soul: record.soul || {},
        state: record.state || {},
        memories: record.memories || {},
        continuity: record.continuity || {},
        material_preferences: record.material_preferences || {},
      };
    },



    async readMemoryFile(fileName, fallback = {}) {
      const params = new URLSearchParams({ file: fileName });
      if (state.currentNovel) params.set('novelPath', state.currentNovel);
      try {
        const data = await this.requestJSON('/api/memory?' + params.toString());
        if (!data.ok) return fallback;
        const raw = JSON.parse(data.content || '{}');
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : fallback;
      } catch {
        return fallback;
      }
    },

    async writeMemoryFile(fileName, value) {
      const data = await this.requestJSON('/api/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: fileName, content: JSON.stringify(value || {}, null, 2), novelPath: state.currentNovel || null }),
      });
      if (!data.ok) throw new Error(data.error || '写入连续性文件失败');
    },

    async syncContinuityFiles(record, quick) {
      if (!state.currentNovel || !record) return;
      const chapter = Number(quick.chapter || record.continuity?.last_seen_chapter || 0) || 0;
      const scene = quick.scene || record.continuity?.last_seen_scene || '';
      const time = quick.time || record.state?.current_time || '';
      const location = quick.location || record.state?.current_location || '';
      const position = quick.position || record.continuity?.last_position || '';
      const event = quick.event || '';
      const stamp = new Date().toISOString();

      const sceneState = await this.readMemoryFile('scene_state.json', { schema_version: 1, participants: [], positions: {}, key_items: [] });
      sceneState.schema_version = sceneState.schema_version || 1;
      if (chapter) sceneState.current_chapter = chapter;
      if (scene) sceneState.current_scene = scene;
      if (time) sceneState.current_time = time;
      if (location) sceneState.current_location = location;
      if (event) sceneState.summary = event;
      sceneState.participants = Array.from(new Set([record.name].concat(Array.isArray(sceneState.participants) ? sceneState.participants : []).filter(Boolean)));
      sceneState.positions = sceneState.positions && typeof sceneState.positions === 'object' && !Array.isArray(sceneState.positions) ? sceneState.positions : {};
      if (position) sceneState.positions[record.name] = position;
      sceneState.last_updated = stamp;
      await this.writeMemoryFile('scene_state.json', sceneState);

      if (chapter || event || time || location) {
        const timeline = await this.readMemoryFile('continuity_timeline.json', { schema_version: 1, current_time: '', chapters: [], events: [] });
        timeline.schema_version = timeline.schema_version || 1;
        if (time) timeline.current_time = time;
        timeline.events = Array.isArray(timeline.events) ? timeline.events : [];
        const summary = event || [record.name, position].filter(Boolean).join(' · ');
        timeline.events.unshift({ chapter, scene, time, location, character: record.name, position, summary, updated_at: stamp });
        timeline.events = timeline.events.slice(0, 120);
        if (chapter) {
          timeline.chapters = Array.isArray(timeline.chapters) ? timeline.chapters : [];
          const idx = timeline.chapters.findIndex(item => Number(item.chapter) === chapter);
          const chapterItem = { chapter, time, location, summary: scene || summary };
          if (idx >= 0) timeline.chapters[idx] = { ...timeline.chapters[idx], ...chapterItem };
          else timeline.chapters.unshift(chapterItem);
        }
        await this.writeMemoryFile('continuity_timeline.json', timeline);
      }
    },


    async readLegacyMemory() {
      const params = new URLSearchParams({ file: 'character_models.json' });
      if (state.currentNovel) params.set('novelPath', state.currentNovel);
      const data = await this.requestJSON('/api/memory?' + params.toString());
      if (!data.ok) throw new Error(data.error || '读取角色模型失败');
      try {
        const raw = JSON.parse(data.content || '{}');
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      } catch (err) {
        throw new Error('角色模型 JSON 格式错误: ' + err.message);
      }
    },

    async writeLegacyMemory(raw) {
      const data = await this.requestJSON('/api/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'character_models.json', content: JSON.stringify(raw || {}, null, 2), novelPath: state.currentNovel || null }),
      });
      if (!data.ok) throw new Error(data.error || '写入角色模型失败');
    },

    async loadLegacy() {
      const raw = await this.readLegacyMemory();
      this._legacyMode = true;
      this._legacyData = raw;
      this._pendingUpdateDraft = null;
      this._pendingUpdateRecord = null;
      this.records = Object.entries(raw).map(([name, value]) => this.normalizeRecord(name, value || {}));
      this.items = this.records.map(record => this.toItem(record));
      state.characters = this.items;
      $id('character-summary').textContent = '共 ' + this.items.length + ' 个人物 · 角色模型 character_models.json';
      this.renderList();
      if (this.current) {
        const still = this.records.find(item => item.id === this.current.id || item.name === this.current.name);
        if (still) {
          this.current = JSON.parse(JSON.stringify(still));
          this.renderList();
          this.renderDetail();
          this.refreshMaterialBindingsForCurrent();
          this.refreshGraphRefsForCurrent();
          return;
        }
      }
      if (this.records.length) {
        await this.open(this.records[0].id || this.records[0].name);
      } else {
        this.current = null;
        $id('character-detail').innerHTML = '<div class="character-empty">还没有人物，点击“+ 人物”创建。</div>'; 
      }
    },

    async load() {
      const list = $id('character-list');
      if (!list) return;
      this._pendingUpdateDraft = null;
      this._pendingUpdateRecord = null;
      if (!state.currentNovel) {
        state.characters = [];
        this.items = [];
        this.records = [];
        this.current = null;
        this.materialBindings = [];
        this._materialBindingsKey = '';
        $id('character-summary').textContent = '请先新建或导入小说项目';
        list.innerHTML = '<div class="character-empty">未选择小说项目</div>'; 
        $id('character-detail').innerHTML = '<div class="character-empty">选择小说后加载人物档案。</div>'; 
        return;
      }
      list.innerHTML = '<div class="character-empty">正在读取人物...</div>'; 
      try {
        const params = new URLSearchParams({ novelPath: state.currentNovel });
        const data = await this.requestJSON('/api/characters?' + params.toString());
        if (!data.ok) throw new Error(data.error || '读取失败');
        this._legacyMode = false;
        this.items = data.items || [];
        this.records = [];
        state.characters = this.items;
        $id('character-summary').textContent = '共 ' + this.items.length + ' 个人物 · 角色档案/*.json';
        this.renderList();
        if (this.current) {
          const still = this.items.find(item => item.id === this.current.id || item.name === this.current.name);
          if (still) await this.open(still.id || still.name);
          else this.current = null;
        } else if (this.items.length) {
          await this.open(this.items[0].id || this.items[0].name);
        } else {
          $id('character-detail').innerHTML = '<div class="character-empty">\u8fd8\u6ca1\u6709\u4eba\u7269\uff0c\u70b9\u51fb\u201c+ \u4eba\u7269\u201d\u521b\u5efa\u3002</div>'; 
        }
      } catch (err) {
        if (this.isMissingRoute(err)) {
          await this.loadLegacy();
          return;
        }
        list.innerHTML = '<div class="character-empty">读取失败：' + esc(err.message) + '</div>'; 
      }
    },

    renderList() {
      const search = $id('character-search');
      const q = ((search && search.value) || '').trim().toLowerCase();
      const filtered = this.items.filter(item => {
        if (!q) return true;
        return [item.name, item.identity, item.current_location, item.emotional_state, item.appearance, (item.aliases || []).join(' ')].join(' ').toLowerCase().includes(q);
      });
      const list = $id('character-list');
      if (!filtered.length) {
        list.innerHTML = '<div class="character-empty">没有匹配的人物</div>';
        return;
      }
      list.innerHTML = filtered.map(item => {
        const active = this.current && (this.current.id === item.id || this.current.name === item.name);
        const meta = [item.identity, item.current_location, item.emotional_state].filter(Boolean).join(' · ') || '未补充状态';
        const seen = item.last_seen_chapter ? '第 ' + item.last_seen_chapter + ' 章' : '未记录出场';
        return '<button class="character-card ' + (active ? 'active' : '') + '" type="button" data-character-key="' + esc(item.id || item.name) + '">' +
          '<strong>' + esc(item.name || '未命名') + '</strong>' +
          '<span>' + esc(meta) + '</span>' +
          '<em>' + esc(seen) + '</em>' +
        '</button>';
      }).join('');
    },

    async open(key) {
      if (!state.currentNovel || !key) return;
      if (this._legacyMode) {
        const found = this.records.find(item => item.id === key || item.name === key);
        if (!found) { toast('❌ 未找到人物: ' + key); return; }
        this.current = JSON.parse(JSON.stringify(found));
        state.activeCharacterId = this.current.id;
        this._dirty = false;
        this.renderList();
        this.renderDetail();
        this.refreshMaterialBindingsForCurrent();
        this.refreshGraphRefsForCurrent();
        return;
      }
      try {
        const params = new URLSearchParams({ novelPath: state.currentNovel });
        const data = await this.requestJSON('/api/characters/' + encodeURIComponent(key) + '?' + params.toString());
        if (!data.ok) throw new Error(data.error || '读取失败');
        this.current = data.character;
        state.activeCharacterId = this.current.id;
        this._dirty = false;
        this.renderList();
        this.renderDetail();
        this.refreshMaterialBindingsForCurrent();
        this.refreshGraphRefsForCurrent();
      } catch (err) {
        if (this.isMissingRoute(err)) {
          await this.loadLegacy();
          return this.open(key);
        }
        toast('❌ 人物读取失败: ' + err.message);
      }
    },

    renderDetail() {
      const c = this.current;
      const detail = $id('character-detail');
      if (!c) { detail.innerHTML = '<div class="character-empty">选择人物后编辑。</div>'; return; }
      detail.innerHTML = '<div class="character-detail-head">' +
        '<div><div class="character-detail-title">' + esc(c.name || '未命名') + '</div><div class="character-detail-sub">' + esc(c.id || '') + '</div></div>' +
        '<div class="character-detail-actions"><button id="character-continuity-toggle" class="btn-sm" type="button">速记</button><button id="character-save" class="btn-sm" type="button">保存</button><button id="character-delete" class="btn-sm danger" type="button">删除</button></div>' +
      '</div>' +
      this.renderContinuityQuick(c) +
      this.renderUpdateDraft() +
      this.renderMaterialBindings(c) +
      this.renderGraphRefs(c) +
      '<div class="character-form">' +
        this.renderGroup('基础设定', 'basic', [
          ['name', '姓名', c.name || ''],
          ['basic.age', '年龄', c.basic?.age || ''],
          ['basic.gender', '性别', c.basic?.gender || ''],
          ['basic.identity', '身份', c.basic?.identity || ''],
          ['basic.appearance', '外貌', c.basic?.appearance || '', 'textarea'],
          ['basic.first_appearance', '首次出场', c.basic?.first_appearance || ''],
        ]) +
        this.renderGroup('角色灵魂', 'soul', [
          ['soul.core_desire', '核心欲望', c.soul?.core_desire || '', 'textarea'],
          ['soul.core_fear', '核心恐惧', c.soul?.core_fear || '', 'textarea'],
          ['soul.personality', '性格', c.soul?.personality || '', 'textarea'],
          ['soul.bottom_line', '底线', c.soul?.bottom_line || '', 'textarea'],
          ['soul.speech_pattern', '说话习惯', c.soul?.speech_pattern || '', 'textarea'],
          ['soul.behavior_pattern', '行为模式', c.soul?.behavior_pattern || '', 'textarea'],
          ['soul.emotional_response', '情绪反应', c.soul?.emotional_response || '', 'textarea'],
          ['soul.taboos', '禁忌/雷点', this.arrayToText(c.soul?.taboos), 'textarea'],
        ]) +
        this.renderGroup('当前状态', 'state', [
          ['state.current_location', '当前位置', c.state?.current_location || ''],
          ['state.current_time', '当前时间', c.state?.current_time || ''],
          ['state.physical_state', '身体状态', c.state?.physical_state || ''],
          ['state.emotional_state', '情绪状态', c.state?.emotional_state || ''],
          ['state.known_information', '已知信息', this.arrayToText(c.state?.known_information), 'textarea'],
          ['state.unknown_information', '未知信息', this.arrayToText(c.state?.unknown_information), 'textarea'],
          ['state.items_carried', '携带物', this.arrayToText(c.state?.items_carried), 'textarea'],
        ]) +
        this.renderGroup('记忆与连续性', 'memory', [
          ['memories.recent', '近期记忆', this.memoryToText(c.memories?.recent), 'textarea'],
          ['memories.long_term', '长期记忆', this.memoryToText(c.memories?.long_term), 'textarea'],
          ['continuity.last_seen_chapter', '最近出场章节', c.continuity?.last_seen_chapter || '', 'number'],
          ['continuity.last_seen_scene', '最近出场场景', c.continuity?.last_seen_scene || ''],
          ['continuity.last_position', '最后站位/座位', c.continuity?.last_position || ''],
          ['continuity.open_threads', '未完成线索', this.arrayToText(c.continuity?.open_threads), 'textarea'],
        ]) +
      '</div>';
      $id('character-save').onclick = () => this.save();
      $id('character-delete').onclick = () => this.remove();
      const quickToggle = $id('character-continuity-toggle');
      if (quickToggle) quickToggle.onclick = () => this.toggleQuickPanel();
      const quickApply = $id('character-continuity-apply');
      if (quickApply) quickApply.onclick = () => this.applyContinuityQuick();
      const draftApply = $id('character-draft-apply');
      if (draftApply) draftApply.onclick = () => this.applyUpdateDraft();
      const draftCancel = $id('character-draft-cancel');
      if (draftCancel) draftCancel.onclick = () => this.cancelUpdateDraft();
      const draftSelectAll = $id('character-draft-select-all');
      if (draftSelectAll) draftSelectAll.onclick = () => this.setUpdateDraftSelection(true);
      const draftSelectNone = $id('character-draft-select-none');
      if (draftSelectNone) draftSelectNone.onclick = () => this.setUpdateDraftSelection(false);
      detail.querySelectorAll('[data-character-draft-index]').forEach(input => {
        input.onchange = () => this.updateDraftChangeSelection(Number(input.dataset.characterDraftIndex), input.checked);
      });
      detail.querySelectorAll('[data-character-material-id]').forEach(btn => {
        btn.onclick = () => this.openMaterialBinding(btn.dataset.characterMaterialId);
      });
      const bindNew = $id('character-bind-material-open');
      if (bindNew) bindNew.onclick = () => this.openMaterialCenterForCharacter();
      detail.querySelectorAll('[data-character-graph-kind]').forEach(btn => {
        btn.onclick = () => {
          ModeSwitcher.switchMode('memory');
          Editor.switchView(btn.dataset.characterGraphKind);
        };
      });
      detail.oninput = (e) => {
        if (e.target.matches('[data-character-field]')) {
          this._dirty = true;
          if (this._pendingUpdateDraft) {
            this._pendingUpdateDraft = null;
            this._pendingUpdateRecord = null;
            const draftEl = $id('character-update-draft');
            if (draftEl) draftEl.remove();
          }
        }
      };
    },

    characterBindingKey(record = this.current) {
      if (!record) return '';
      return String(record.name || record.id || '').trim();
    },

    characterBindingKeys(record = this.current) {
      if (!record) return [];
      return Array.from(new Set([record.name, record.id].concat(record.aliases || [])
        .map(value => String(value || '').trim())
        .filter(Boolean)));
    },

    async refreshMaterialBindingsForCurrent() {
      const c = this.current;
      const key = this.characterBindingKey(c);
      const keys = this.characterBindingKeys(c).map(value => value.toLowerCase());
      this._materialBindingsKey = key;
      if (!state.currentNovel || !keys.length) {
        this.materialBindings = [];
        this.updateMaterialBindingsView();
        return;
      }
      try {
        const params = new URLSearchParams({ novelPath: state.currentNovel, targetType: 'character' });
        const data = await this.requestJSON('/api/material-bindings?' + params.toString());
        if (!data.ok) throw new Error(data.error || '读取关联素材失败');
        if (this.characterBindingKey(this.current) !== key) return;
        this.materialBindings = (data.items || []).filter(record => {
          const target = record.target || {};
          const values = [target.id, target.label, target.name]
            .map(value => String(value || '').trim().toLowerCase())
            .filter(Boolean);
          return values.some(value => keys.includes(value));
        });
        this.updateMaterialBindingsView();
      } catch (err) {
        if (this.characterBindingKey(this.current) !== key) return;
        this.materialBindings = [];
        this.updateMaterialBindingsView('关联素材读取失败：' + err.message);
      }
    },

    async refreshGraphRefsForCurrent() {
      const c = this.current;
      const key = this.characterBindingKey(c);
      const keys = this.characterBindingKeys(c).map(value => value.toLowerCase());
      this._graphRefsKey = key;
      if (!state.currentNovel || !keys.length) {
        this.graphRefs = [];
        this.updateGraphRefsView();
        return;
      }
      try {
        const refs = [];
        for (const kind of ['outline', 'plot']) {
          const params = new URLSearchParams({ novelPath: state.currentNovel, kind });
          const data = await this.requestJSON('/api/story-graph?' + params.toString());
          if (!data.ok || !data.graph) continue;
          (data.graph.nodes || []).forEach((node, index) => {
            const charIds = Array.isArray(node.character_ids) ? node.character_ids : (Array.isArray(node.characters) ? node.characters : []);
            const match = charIds.map(value => String(value || '').trim().toLowerCase()).some(value => keys.includes(value));
            if (match) refs.push({
              kind,
              index,
              type: node.type || 'event',
              title: node.title || node.body || '未命名节点',
              body: node.body || '',
            });
          });
        }
        if (this.characterBindingKey(this.current) !== key) return;
        this.graphRefs = refs;
        this.updateGraphRefsView();
      } catch (err) {
        if (this.characterBindingKey(this.current) !== key) return;
        this.graphRefs = [];
        this.updateGraphRefsView('图谱关联读取失败：' + err.message);
      }
    },

    updateGraphRefsView(message) {
      const box = $id('character-graph-refs');
      if (!box || !this.current) return;
      box.outerHTML = this.renderGraphRefs(this.current, message);
      const next = $id('character-graph-refs');
      if (!next) return;
      next.querySelectorAll('[data-character-graph-kind]').forEach(btn => {
        btn.onclick = () => {
          ModeSwitcher.switchMode('memory');
          Editor.switchView(btn.dataset.characterGraphKind);
        };
      });
    },

    renderGraphRefs(c, message = '') {
      const refs = Array.isArray(this.graphRefs) ? this.graphRefs : [];
      const kindName = kind => kind === 'outline' ? '大纲图' : '情节图谱';
      const body = message
        ? '<div class="character-material-empty warn">' + esc(message) + '</div>'
        : refs.length ? refs.map(ref => {
          const meta = [kindName(ref.kind), ref.type || 'event'].filter(Boolean).join(' · ');
          return '<button class="character-material-card" type="button" data-character-graph-kind="' + esc(ref.kind) + '">' +
            '<strong>' + esc(ref.title) + '</strong>' +
            '<span>' + esc(meta) + '</span>' +
          '</button>';
        }).join('')
        : '<div class="character-material-empty">暂无图谱关联</div>';
      return '<section id="character-graph-refs" class="character-material-bindings character-graph-refs">' +
        '<div class="character-material-head"><div><strong>参与图谱节点</strong><span>只读引用，不写入角色事实</span></div></div>' +
        '<div class="character-material-list">' + body + '</div>' +
      '</section>';
    },

    updateMaterialBindingsView(message) {
      const box = $id('character-material-bindings');
      if (!box || !this.current) return;
      box.outerHTML = this.renderMaterialBindings(this.current, message);
      const next = $id('character-material-bindings');
      if (!next) return;
      next.querySelectorAll('[data-character-material-id]').forEach(btn => {
        btn.onclick = () => this.openMaterialBinding(btn.dataset.characterMaterialId);
      });
      const bindNew = $id('character-bind-material-open');
      if (bindNew) bindNew.onclick = () => this.openMaterialCenterForCharacter();
    },

    renderMaterialBindings(c, message = '') {
      const records = Array.isArray(this.materialBindings) ? this.materialBindings : [];
      const body = message
        ? '<div class="character-material-empty warn">' + esc(message) + '</div>'
        : records.length ? records.map(record => {
          const title = record.material_title || record.material_id || '未知素材';
          const category = record.material_category_name || record.material_category || '';
          const meta = [category, record.material_archived_at ? '已归档' : '', record.note || ''].filter(Boolean).join(' · ');
          return '<button class="character-material-card" type="button" data-character-material-id="' + esc(record.material_id || '') + '">' +
            '<strong>' + esc(title) + '</strong>' +
            '<span>' + esc(meta || '点击打开素材绑定') + '</span>' +
          '</button>';
        }).join('')
        : '<div class="character-material-empty">暂无关联素材</div>';
      return '<section id="character-material-bindings" class="character-material-bindings">' +
        '<div class="character-material-head"><div><strong>关联素材</strong><span>只读引用，不写入角色事实</span></div><button id="character-bind-material-open" class="btn-sm" type="button">绑定素材</button></div>' +
        '<div class="character-material-list">' + body + '</div>' +
      '</section>';
    },

    async openMaterialBinding(id) {
      if (!id || !window.MaterialCenter) return;
      try {
        await window.MaterialCenter.openBoundMaterial(id);
      } catch (err) {
        toast('未找到关联素材');
      }
    },

    async openMaterialCenterForCharacter() {
      if (!window.MaterialCenter) return;
      const c = this.current;
      const label = this.characterBindingKey(c);
      await window.MaterialCenter.focusItem(null, {
        mode: 'bind',
        status: label ? '已打开素材中心，可将素材绑定给角色：' + label : '已打开素材中心，可为角色绑定素材。',
      });
      const input = $id('material-bind-characters');
      const existingNames = String(input?.value || '').split(/\r?\n/).map(s => s.trim());
      if (input && label && !existingNames.includes(label)) {
        input.value = (input.value ? input.value.trim() + '\n' : '') + label;
        input.focus();
      }
      if (window.MaterialCenter.setStatus) {
        const hasSelected = !!window.MaterialCenter.selectedId;
        window.MaterialCenter.setStatus(hasSelected
          ? '已带入角色名，点击“保存绑定”即可关联当前素材。'
          : '先选择或新建素材，再保存绑定给角色：' + (label || '当前人物'), 'ok');
      }
    },

    renderContinuityQuick(c) {
      const chapter = c.continuity?.last_seen_chapter || '';
      const scene = c.continuity?.last_seen_scene || '';
      const time = c.state?.current_time || '';
      const location = c.state?.current_location || '';
      const position = c.continuity?.last_position || '';
      const emotion = c.state?.emotional_state || '';
      return '<section id="character-continuity-panel" class="character-continuity-panel hidden">' +
        '<div class="character-continuity-grid">' +
          this.renderQuickField('quick.chapter', '章节', chapter, 'number') +
          this.renderQuickField('quick.scene', '场景', scene) +
          this.renderQuickField('quick.time', '当前时间', time) +
          this.renderQuickField('quick.location', '当前位置', location) +
          this.renderQuickField('quick.position', '站位/座位/关键位置', position) +
          this.renderQuickField('quick.emotion', '情绪状态', emotion) +
          this.renderQuickField('quick.event', '本次事件/记忆', '', 'textarea') +
          this.renderQuickField('quick.thread', '新增未完成线索', '', 'textarea') +
        '</div>' +
        '<div class="character-continuity-actions"><button id="character-continuity-apply" class="btn-sm" type="button">写入速记</button></div>' +
      '</section>';
    },

    renderQuickField(path, label, value, type) {
      const common = 'data-character-quick="' + esc(path) + '"';
      if (type === 'textarea') return '<label class="character-field full"><span>' + esc(label) + '</span><textarea ' + common + ' rows="2">' + esc(value || '') + '</textarea></label>';
      return '<label class="character-field"><span>' + esc(label) + '</span><input ' + common + ' type="' + (type || 'text') + '" value="' + esc(value || '') + '" /></label>';
    },

    toggleQuickPanel() {
      const panel = $id('character-continuity-panel');
      if (panel) panel.classList.toggle('hidden');
    },

    quickValue(path) {
      const el = document.querySelector('[data-character-quick="' + path + '"]');
      return el ? el.value.trim() : '';
    },

    async applyContinuityQuick() {
      if (!this.current) return;
      const record = this.collect();
      const chapter = this.quickValue('quick.chapter');
      const scene = this.quickValue('quick.scene');
      const time = this.quickValue('quick.time');
      const location = this.quickValue('quick.location');
      const position = this.quickValue('quick.position');
      const emotion = this.quickValue('quick.emotion');
      const event = this.quickValue('quick.event');
      const thread = this.quickValue('quick.thread');
      const quick = { chapter, scene, time, location, position, emotion, event, thread };
      record.state = record.state || {};
      record.continuity = record.continuity || {};
      record.memories = record.memories || { recent: [], long_term: [], chapter_events: [] };
      if (chapter) record.continuity.last_seen_chapter = Number(chapter) || 0;
      if (scene) record.continuity.last_seen_scene = scene;
      if (time) record.state.current_time = time;
      if (location) record.state.current_location = location;
      if (position) record.continuity.last_position = position;
      if (emotion) record.state.emotional_state = emotion;
      if (event) {
        const summary = [chapter ? '第' + chapter + '章' : '', scene, event].filter(Boolean).join(' · ');
        record.memories.recent = [{ summary }].concat(Array.isArray(record.memories.recent) ? record.memories.recent : []).slice(0, 12);
        record.memories.chapter_events = [{ chapter: Number(chapter) || 0, scene, time, location, position, summary: event, updated_at: new Date().toISOString() }].concat(Array.isArray(record.memories.chapter_events) ? record.memories.chapter_events : []).slice(0, 24);
      }
      if (thread) record.continuity.open_threads = Array.from(new Set([thread].concat(record.continuity.open_threads || [])));
      this.current = record;
      try {
        await this.saveDirect(record, '✅ 人物已保存');
      } catch (err) {
        toast('❌ 人物保存失败：' + err.message);
        return;
      }
      try {
        await this.syncContinuityFiles(record, quick);
      } catch (err) {
        console.warn('[CharacterManager] sync continuity files failed:', err);
        toast('人物已保存，但同步连续性文件失败: ' + err.message);
        return;
      }
      toast('✅ 连续性速记已写入并同步场景状态');
    },

    renderGroup(title, key, rows) {
      return '<section class="character-group" data-group="' + esc(key) + '"><h4>' + esc(title) + '</h4>' + rows.map(([path, label, value, type]) => this.renderField(path, label, value, type)).join('') + '</section>';
    },

    renderField(path, label, value, type) {
      const common = 'data-character-field="' + esc(path) + '"';
      if (type === 'textarea') return '<label class="character-field full"><span>' + esc(label) + '</span><textarea ' + common + ' rows="3">' + esc(value || '') + '</textarea></label>';
      return '<label class="character-field"><span>' + esc(label) + '</span><input ' + common + ' type="' + (type || 'text') + '" value="' + esc(value || '') + '" /></label>';
    },

    arrayToText(value) {
      if (!Array.isArray(value)) return value ? String(value) : '';
      return value.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\n');
    },

    memoryToText(value) {
      if (!Array.isArray(value)) return value ? String(value) : '';
      return value.map(item => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') return item.summary || item.content || JSON.stringify(item);
        return String(item || '');
      }).filter(Boolean).join('\n');
    },

    textToArray(text) { return String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean); },

    setPath(obj, path, value) {
      const parts = path.split('.');
      let cur = obj;
      while (parts.length > 1) {
        const key = parts.shift();
        cur[key] = cur[key] && typeof cur[key] === 'object' && !Array.isArray(cur[key]) ? cur[key] : {};
        cur = cur[key];
      }
      cur[parts[0]] = value;
    },

    cloneValue(value) {
      if (value === undefined) return undefined;
      return JSON.parse(JSON.stringify(value));
    },

    isDraftArrayIndex(value) {
      return /^\d+$/.test(String(value || ''));
    },

    setDraftPath(obj, pathName, value) {
      const parts = String(pathName || '').split('.').filter(Boolean);
      if (!parts.length) return obj;
      let cur = obj;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const key = parts[i];
        const nextKey = parts[i + 1];
        const nextValue = this.isDraftArrayIndex(nextKey) ? [] : {};
        if (Array.isArray(cur) && this.isDraftArrayIndex(key)) {
          const index = Number(key);
          if (!cur[index] || typeof cur[index] !== 'object') cur[index] = nextValue;
          cur = cur[index];
        } else {
          if (!cur[key] || typeof cur[key] !== 'object') cur[key] = nextValue;
          cur = cur[key];
        }
      }
      const last = parts[parts.length - 1];
      const next = this.cloneValue(value);
      if (Array.isArray(cur) && this.isDraftArrayIndex(last)) cur[Number(last)] = next;
      else cur[last] = next;
      return obj;
    },

    collect() {
      const base = JSON.parse(JSON.stringify(this.current || this.blank()));
      $$('#character-detail [data-character-field]').forEach(input => {
        const path = input.dataset.characterField;
        let value = input.value;
        if (/known_information|unknown_information|items_carried|taboos|open_threads/.test(path)) value = this.textToArray(value);
        if (/memories\.(recent|long_term)/.test(path)) value = this.textToArray(value).map(summary => ({ summary }));
        if (path === 'continuity.last_seen_chapter') value = Number(value) || 0;
        this.setPath(base, path, value);
      });
      base.id = base.id || base.name;
      return base;
    },

    stringifyDraftValue(value) {
      if (value === undefined || value === null || value === '') return '\u2014';
      if (typeof value === 'string') return value;
      return JSON.stringify(value, null, 2);
    },

    normalizeUpdateDraft(draft, record) {
      const next = draft || { character: record?.name || this.current?.name || '', record, changes: [] };
      next.record = next.record || record;
      next.changes = (Array.isArray(next.changes) ? next.changes : []).map(change => ({
        ...change,
        accepted: change.accepted !== false,
      }));
      return next;
    },

    selectedUpdateChanges() {
      const changes = Array.isArray(this._pendingUpdateDraft?.changes) ? this._pendingUpdateDraft.changes : [];
      return changes.filter(change => change.accepted !== false);
    },

    refreshUpdateDraftSelectionMeta() {
      const changes = Array.isArray(this._pendingUpdateDraft?.changes) ? this._pendingUpdateDraft.changes : [];
      const selected = this.selectedUpdateChanges().length;
      const meta = $id('character-draft-selection-meta');
      if (meta) meta.textContent = '\u5df2\u9009\u62e9 ' + selected + '/' + changes.length + ' \u9879\u53d8\u66f4';
      const apply = $id('character-draft-apply');
      if (apply) apply.disabled = selected <= 0;
    },

    updateDraftChangeSelection(index, accepted) {
      const changes = Array.isArray(this._pendingUpdateDraft?.changes) ? this._pendingUpdateDraft.changes : [];
      if (!changes[index]) return;
      changes[index].accepted = accepted;
      const input = document.querySelector('[data-character-draft-index="' + index + '"]');
      const row = input?.closest('.character-draft-change');
      if (row) row.classList.toggle('is-rejected', !accepted);
      this.refreshUpdateDraftSelectionMeta();
    },

    setUpdateDraftSelection(accepted) {
      const changes = Array.isArray(this._pendingUpdateDraft?.changes) ? this._pendingUpdateDraft.changes : [];
      changes.forEach((change, index) => {
        change.accepted = accepted;
        const input = document.querySelector('[data-character-draft-index="' + index + '"]');
        if (input) input.checked = accepted;
        const row = input?.closest('.character-draft-change');
        if (row) row.classList.toggle('is-rejected', !accepted);
      });
      this.refreshUpdateDraftSelectionMeta();
    },

    renderUpdateDraft() {
      const draft = this._pendingUpdateDraft;
      if (!draft) return '';
      const changes = Array.isArray(draft.changes) ? draft.changes : [];
      const selectedCount = this.selectedUpdateChanges().length;
      const rows = changes.length ? changes.map((change, index) => {
        const accepted = change.accepted !== false;
        const review = change.requires_review ? '<em>\u9700\u786e\u8ba4</em>' : '<em>\u53ef\u76f4\u63a5\u5e94\u7528</em>';
        return '<div class="character-draft-change' + (accepted ? '' : ' is-rejected') + '">' +
          '<div class="character-draft-path"><label class="character-draft-toggle"><input type="checkbox" data-character-draft-index="' + index + '" ' + (accepted ? 'checked' : '') + ' /><span>\u91c7\u7eb3</span></label><code>' + esc(change.path || '') + '</code>' + review + '</div>' +
          '<div class="character-draft-values"><pre>' + esc(this.stringifyDraftValue(change.before)) + '</pre><span>\u2192</span><pre>' + esc(this.stringifyDraftValue(change.after)) + '</pre></div>' +
          '<div class="character-draft-reason">' + esc(change.reason || '\u89d2\u8272\u6863\u6848\u5b57\u6bb5\u53d8\u66f4\u3002') + '</div>' +
        '</div>';
      }).join('') : '<div class="character-draft-empty">\u6ca1\u6709\u68c0\u6d4b\u5230\u9700\u8981\u5e94\u7528\u7684\u53d8\u66f4\u3002</div>';
      const more = '<span id="character-draft-selection-meta">\u5df2\u9009\u62e9 ' + selectedCount + '/' + changes.length + ' \u9879\u53d8\u66f4</span>';
      return '<section id="character-update-draft" class="character-update-draft">' +
        '<div class="character-draft-head"><div><strong>\u89d2\u8272\u66f4\u65b0\u8349\u6848</strong><span>' + esc(draft.character || this.current?.name || '') + ' · ' + changes.length + ' \u9879\u53d8\u66f4</span></div>' + more + '</div>' +
        '<div class="character-draft-tools"><button id="character-draft-select-all" class="btn-mini" type="button">\u5168\u9009</button><button id="character-draft-select-none" class="btn-mini" type="button">\u6e05\u7a7a</button><span>\u53ea\u6709\u91c7\u7eb3\u7684\u53d8\u66f4\u4f1a\u5199\u5165\u89d2\u8272\u6863\u6848</span></div>' +
        rows +
        '<div class="character-draft-actions"><button id="character-draft-cancel" class="btn-sm" type="button">\u53d6\u6d88</button><button id="character-draft-apply" class="btn-sm" type="button" ' + (selectedCount ? '' : 'disabled') + '>\u5e94\u7528\u5df2\u9009</button></div>' +
      '</section>';
    },

    async extractUpdateDraft(record) {
      const data = await this.requestJSON('/api/characters/extract-updates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          novelPath: state.currentNovel,
          key: this.current?.id || this.current?.name,
          before: this.current,
          after: record,
        }),
      });
      if (!data.ok) throw new Error(data.error || '\u751f\u6210\u8349\u6848\u5931\u8d25');
      return this.normalizeUpdateDraft(data.draft || { character: record.name, record, changes: data.changes || [] }, record);
    },

    async saveDirect(record, successMessage = '\u2705 \u4eba\u7269\u5df2\u4fdd\u5b58') {
      if (this._legacyMode) {
        await this.saveLegacyRecord(record);
        toast(successMessage);
        await this.loadLegacy();
        return { ok: true, character: this.current };
      }
      const data = await this.requestJSON('/api/characters/' + encodeURIComponent(this.current.id || this.current.name), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ novelPath: state.currentNovel, record }),
      });
      if (!data.ok) throw new Error(data.error || '\u4fdd\u5b58\u5931\u8d25');
      this.current = data.character;
      this._dirty = false;
      this._pendingUpdateDraft = null;
      this._pendingUpdateRecord = null;
      toast(successMessage);
      await this.load();
      return data;
    },

    async applyUpdateDraft() {
      if (!this._pendingUpdateDraft) return;
      try {
        const selected = this.selectedUpdateChanges();
        if (!selected.length) throw new Error('\u8bf7\u81f3\u5c11\u91c7\u7eb3\u4e00\u9879\u53d8\u66f4');
        const selectedDraft = {
          ...this._pendingUpdateDraft,
          changes: selected,
          record: this.buildSelectedUpdateRecord(selected),
        };
        const data = await this.requestJSON('/api/characters/apply-updates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ novelPath: state.currentNovel, draft: selectedDraft }),
        });
        if (!data.ok) throw new Error(data.error || '\u5e94\u7528\u8349\u6848\u5931\u8d25');
        this.current = data.character;
        this._dirty = false;
        this._pendingUpdateDraft = null;
        this._pendingUpdateRecord = null;
        toast('\u2705 \u5df2\u5e94\u7528 ' + selected.length + ' \u9879\u89d2\u8272\u53d8\u66f4');
        await this.load();
      } catch (err) {
        toast('\u274c \u5e94\u7528\u8349\u6848\u5931\u8d25\uff1a' + err.message);
      }
    },

    buildSelectedUpdateRecord(changes) {
      const record = this.cloneValue(this.current || this.blank(this._pendingUpdateDraft?.character || '\u672a\u547d\u540d\u89d2\u8272'));
      (changes || []).forEach(change => {
        if (change && change.path) this.setDraftPath(record, change.path, change.after);
      });
      record.id = record.id || this._pendingUpdateDraft?.character_id || record.name;
      return record;
    },

    cancelUpdateDraft() {
      this._pendingUpdateDraft = null;
      this._pendingUpdateRecord = null;
      this.renderDetail();
      toast('\u5df2\u53d6\u6d88\u66f4\u65b0\u8349\u6848');
    },

    async saveLegacyRecord(record) {
      const raw = { ...(this._legacyData || await this.readLegacyMemory()) };
      const oldKey = this.current?.name || record.name;
      const nextKey = record.name || oldKey || '未命名角色';
      const previous = raw[oldKey] || raw[nextKey] || {};
      if (oldKey && oldKey !== nextKey) delete raw[oldKey];
      raw[nextKey] = this.recordToLegacy(record, previous);
      await this.writeLegacyMemory(raw);
      this._legacyData = raw;
      this.current = this.normalizeRecord(nextKey, raw[nextKey]);
      this._dirty = false;
    },

    async save() {
      if (!state.currentNovel || !this.current) return;
      const record = this.collect();
      try {
        if (this._legacyMode) {
          await this.saveDirect(record, '\u2705 \u4eba\u7269\u5df2\u4fdd\u5b58\u5230\u89d2\u8272\u6a21\u578b');
          return;
        }
        const draft = await this.extractUpdateDraft(record);
        const changes = Array.isArray(draft?.changes) ? draft.changes : [];
        if (!changes.length) {
          toast('\u672a\u68c0\u6d4b\u5230\u4eba\u7269\u53d8\u66f4');
          return;
        }
        this._pendingUpdateDraft = draft;
        this._pendingUpdateRecord = record;
        this.renderDetail();
        toast('\u5df2\u751f\u6210\u89d2\u8272\u66f4\u65b0\u8349\u6848\uff0c\u8bf7\u786e\u8ba4\u540e\u5e94\u7528');
      } catch (err) {
        if (!this._legacyMode && this.isMissingRoute(err)) {
          try {
            await this.saveDirect(record);
          } catch (saveErr) {
            toast('\u274c \u4fdd\u5b58\u4eba\u7269\u5931\u8d25\uff1a' + saveErr.message);
          }
          return;
        }
        toast('\u274c \u751f\u6210\u66f4\u65b0\u8349\u6848\u5931\u8d25\uff1a' + err.message);
      }
    },

    async create() {
      if (!state.currentNovel) { toast('请先选择小说项目'); return; }
      const existing = new Set(this.items.map(i => i.name));
      let name = '新人物';
      let i = 2;
      while (existing.has(name)) { name = '新人物' + i; i += 1; }
      const record = this.blank(name);
      try {
        if (this._legacyMode) {
          await this.saveLegacyRecord(record);
          toast('✅ 已创建人物');
          await this.loadLegacy();
          await this.open(name);
          return;
        }
        const data = await this.requestJSON('/api/characters', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ novelPath: state.currentNovel, record }),
        });
        if (!data.ok) throw new Error(data.error || '创建失败');
        toast('✅ 已创建人物');
        await this.load();
        await this.open(data.character.id || data.character.name);
      } catch (err) {
        if (this.isMissingRoute(err)) {
          this._legacyMode = true;
          await this.saveLegacyRecord(record);
          toast('✅ 已创建人物');
          await this.loadLegacy();
          await this.open(name);
          return;
        }
        toast('❌ 创建人物失败: ' + err.message);
      }
    },

    async remove() {
      if (!this.current || !confirm('删除人物「' + this.current.name + '」？')) return;
      try {
        if (this._legacyMode) {
          const raw = { ...(this._legacyData || await this.readLegacyMemory()) };
          delete raw[this.current.name];
          delete raw[this.current.id];
          await this.writeLegacyMemory(raw);
          this._legacyData = raw;
          this.current = null;
          toast('已删除人物');
          await this.loadLegacy();
          return;
        }
        const params = new URLSearchParams({ novelPath: state.currentNovel });
        const data = await this.requestJSON('/api/characters/' + encodeURIComponent(this.current.id || this.current.name) + '?' + params.toString(), { method: 'DELETE' });
        if (!data.ok) throw new Error(data.error || '删除失败');
        this.current = null;
        toast('已删除人物');
        await this.load();
      } catch (err) {
        if (this.isMissingRoute(err)) {
          this._legacyMode = true;
          return this.remove();
        }
        toast('❌ 删除失败: ' + err.message);
      }
    },

    async reindex() {
      if (!state.currentNovel) { toast('请先选择小说项目'); return; }
      try {
        if (this._legacyMode) {
          await this.loadLegacy();
          toast('✅ 角色模型已刷新');
          return;
        }
        const data = await this.requestJSON('/api/characters/reindex', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ novelPath: state.currentNovel }),
        });
        if (!data.ok) throw new Error(data.error || '重建失败');
        toast('✅ 角色索引已重建');
        await this.load();
      } catch (err) {
        if (this.isMissingRoute(err)) {
          this._legacyMode = true;
          await this.loadLegacy();
          toast('✅ 角色模型已刷新');
          return;
        }
        toast('❌ 重建索引失败: ' + err.message);
      }
    },
  };
  window.CharacterManager = CharacterManager;
  // ────────────────────────────────
  // 8. 设置中心：作者长期记忆
  // ────────────────────────────────
  const AuthorMemorySettings = {
    loaded: false,
    rawMode: false,
    memory: null,
    source: '',

    defaultMemory() {
      return {
        schema_version: 1,
        author_preferences: {
          style: [],
          pacing: [],
          taboo: [],
          revision_notes: [],
        },
        reusable_materials: {
          dialogue_patterns: [],
          emotion_words: [],
          description_methods: [],
        },
        updated_at: '',
      };
    },

    ensureShape(value) {
      const base = this.defaultMemory();
      const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      const next = { ...base, ...src };
      next.author_preferences = { ...base.author_preferences, ...(src.author_preferences || {}) };
      next.reusable_materials = { ...base.reusable_materials, ...(src.reusable_materials || {}) };
      return next;
    },

    toLines(value) {
      if (!Array.isArray(value)) return value ? String(value) : '';
      return value.map(item => {
        if (item == null) return '';
        return typeof item === 'object' ? JSON.stringify(item) : String(item);
      }).filter(Boolean).join('\n');
    },

    fromLines(value) {
      return String(value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    },

    getByPath(obj, path) {
      return String(path).split('.').reduce((cur, key) => cur && cur[key], obj);
    },

    setByPath(obj, path, value) {
      const parts = String(path).split('.');
      let cur = obj;
      parts.slice(0, -1).forEach(key => {
        cur[key] = cur[key] && typeof cur[key] === 'object' ? cur[key] : {};
        cur = cur[key];
      });
      cur[parts[parts.length - 1]] = value;
    },

    setStatus(text, kind = 'ok') {
      const el = $id('author-memory-status');
      if (!el) return;
      el.textContent = text;
      el.className = 'memory-validation ' + kind;
    },

    render(memory, source) {
      this.memory = this.ensureShape(memory);
      this.source = source || this.source || '';
      $$('[data-author-memory-field]').forEach(el => {
        el.value = this.toLines(this.getByPath(this.memory, el.dataset.authorMemoryField));
      });
      const raw = $id('author-memory-raw');
      if (raw) raw.value = JSON.stringify(this.memory, null, 2);
      const sourceEl = $id('author-memory-source');
      if (sourceEl) sourceEl.textContent = '存储位置：' + (this.source || '本机作者记忆文件');
      const updatedEl = $id('author-memory-updated');
      if (updatedEl) updatedEl.textContent = '更新时间：' + (this.memory.updated_at ? fmtTime(this.memory.updated_at) : '尚未保存');
      this.loaded = true;
      this.setStatus('已读取作者长期记忆。总控会把这些内容当作偏好和素材习惯，不当作当前小说事实。', 'ok');
    },

    collectFromForm() {
      const next = this.ensureShape(this.memory);
      $$('[data-author-memory-field]').forEach(el => {
        this.setByPath(next, el.dataset.authorMemoryField, this.fromLines(el.value));
      });
      next.schema_version = Number(next.schema_version) || 1;
      return next;
    },

    async load(force = false) {
      if (this.loaded && !force) {
        this.render(this.memory, this.source);
        return;
      }
      this.setStatus('正在读取作者长期记忆...', 'warn');
      try {
        const res = await fetch('/api/author-memory');
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '读取失败');
        this.rawMode = false;
        $id('author-memory-form').classList.remove('hidden');
        $id('author-memory-raw').classList.add('hidden');
        $id('author-memory-toggle-raw').classList.remove('active');
        this.render(data.memory, data.source);
      } catch (err) {
        this.setStatus('读取失败：' + err.message, 'error');
      }
    },

    async save() {
      let payload;
      try {
        payload = this.rawMode ? JSON.parse($id('author-memory-raw').value || '{}') : this.collectFromForm();
      } catch (err) {
        this.setStatus('JSON 解析失败：' + err.message, 'error');
        toast('❌ 作者记忆 JSON 格式有误');
        return;
      }
      this.setStatus('正在保存作者长期记忆...', 'warn');
      try {
        const res = await fetch('/api/author-memory', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memory: payload }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '保存失败');
        this.render(data.memory, data.source);
        if (this.rawMode) $id('author-memory-raw').value = JSON.stringify(this.memory, null, 2);
        toast('✅ 作者长期记忆已保存');
      } catch (err) {
        this.setStatus('保存失败：' + err.message, 'error');
        toast('❌ 作者记忆保存失败');
      }
    },

    toggleRaw() {
      if (this.rawMode) {
        try {
          this.memory = this.ensureShape(JSON.parse($id('author-memory-raw').value || '{}'));
        } catch (err) {
          this.setStatus('JSON 解析失败：' + err.message, 'error');
          return;
        }
        this.rawMode = false;
        $id('author-memory-form').classList.remove('hidden');
        $id('author-memory-raw').classList.add('hidden');
        $id('author-memory-toggle-raw').classList.remove('active');
        this.render(this.memory, this.source);
        return;
      }
      this.memory = this.collectFromForm();
      this.rawMode = true;
      $id('author-memory-raw').value = JSON.stringify(this.memory, null, 2);
      $id('author-memory-form').classList.add('hidden');
      $id('author-memory-raw').classList.remove('hidden');
      $id('author-memory-toggle-raw').classList.add('active');
      this.setStatus('JSON 源码模式：保存前会校验格式。', 'warn');
    },
  };

  // ────────────────────────────────
  // 8b. 设置中心：素材处理中心
  // ────────────────────────────────
  const MaterialCenter = {
    categories: [],
    items: [],
    currentBindings: [],
    bindingOverview: [],
    selectedCategory: '',
    selectedId: '',
    showArchived: false,
    loaded: false,

    setStatus(text, kind = 'ok') {
      const el = $id('material-status');
      if (!el) return;
      el.textContent = text;
      el.className = 'memory-validation ' + kind;
    },

    splitLines(value) {
      return String(value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    },

    joinLines(value) {
      return Array.isArray(value) ? value.map(v => String(v || '').trim()).filter(Boolean).join('\n') : String(value || '');
    },

    async requestJSON(url, options = {}) {
      const timeoutMs = Number(options.timeoutMs || 30000);
      const fetchOptions = { ...options };
      delete fetchOptions.timeoutMs;
      let timer = null;
      const controller = typeof AbortController !== 'undefined' && !fetchOptions.signal ? new AbortController() : null;
      if (controller && timeoutMs > 0) {
        fetchOptions.signal = controller.signal;
        timer = setTimeout(() => controller.abort(), timeoutMs);
      }
      try {
        const res = await fetch(url, fetchOptions);
        const text = await res.text();
        let data = {};
        if (text.trim()) {
          try { data = JSON.parse(text); }
          catch { throw new Error(text.trim() || ('HTTP ' + res.status)); }
        }
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      } catch (err) {
        if (err && err.name === 'AbortError') throw new Error('请求超时，请稍后重试或刷新素材库');
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    async load(force = false) {
      if (this.loaded && !force) {
        this.renderCategories();
        this.renderList();
        return;
      }
      this.setStatus('正在读取全局素材库...', 'warn');
      try {
        const data = await this.requestJSON('/api/material-categories');
        if (!data.ok) throw new Error(data.error || '读取分类失败');
        this.categories = data.categories || [];
        if (!this.selectedCategory) this.selectedCategory = (this.categories[0] && this.categories[0].key) || '';
        this.loaded = true;
        this.renderCategories();
        this.renderCategorySelect();
        await this.loadItems();
        await this.loadBindingOverview();
        this.setStatus(this.showArchived ? '已读取归档素材。可恢复后重新复用。' : '已读取全局素材库。素材可被 Inspiration 归档，再由总控筛选使用。', 'ok');
      } catch (err) {
        this.setStatus('素材库读取失败：' + err.message, 'error');
        const box = $id('material-list');
        if (box) box.innerHTML = '<div class="settings-loading">素材库读取失败</div>';
      }
    },

    archiveQuery() {
      const params = new URLSearchParams();
      if (this.selectedCategory) params.set('category', this.selectedCategory);
      const q = (($id('material-search') && $id('material-search').value) || '').trim();
      if (q) params.set('q', q);
      if (this.showArchived) params.set('archived', '1');
      return params;
    },

    async loadItems() {
      const params = this.archiveQuery();
      const data = await this.requestJSON('/api/materials?' + params.toString());
      if (!data.ok) throw new Error(data.error || '读取素材失败');
      this.items = data.items || [];
      this.renderList();
      this.renderBindingOverview();
      return data;
    },

    renderCategories() {
      const box = $id('material-category-list');
      if (!box) return;
      if (!this.categories.length) {
        box.innerHTML = '<div class="settings-loading">暂无分类</div>';
        return;
      }
      box.innerHTML = this.categories.map(cat => {
        const active = cat.key === this.selectedCategory ? ' active' : '';
        return '<button class="material-category-item' + active + '" type="button" data-material-category="' + esc(cat.key) + '">' +
          '<strong>' + esc(cat.name) + '</strong>' +
          '<span>' + esc(cat.desc || '') + '</span>' +
        '</button>';
      }).join('');
    },

    renderCategorySelect() {
      const sel = $id('material-category');
      if (!sel) return;
      sel.innerHTML = this.categories.map(cat => '<option value="' + esc(cat.key) + '">' + esc(cat.name) + '</option>').join('');
      sel.value = this.selectedCategory || (this.categories[0] && this.categories[0].key) || '';
    },

    renderList() {
      const box = $id('material-list');
      if (!box) return;
      if (!this.items.length) {
        box.innerHTML = '<div class="settings-loading">' + (this.showArchived ? '暂无归档素材。' : '当前分类暂无素材。') + '</div>';
        return;
      }
      box.innerHTML = this.items.map(item => {
        const active = item.id === this.selectedId ? ' active' : '';
        const stateBadge = item.archived_at ? '<span class="material-card-state archived">已归档</span>' : '';
        const tags = (item.tags || []).slice(0, 3).map(t => '<span>' + esc(t) + '</span>').join('');
        const assetBadge = item.attachments && item.attachments.length ? '<span class="material-card-asset-badge">附件 ' + item.attachments.length + '</span>' : '';
        return '<article class="material-card' + active + (item.archived_at ? ' archived is-archived' : '') + '" data-material-id="' + esc(item.id || '') + '">' +
          '<div class="material-card-head"><strong>' + esc(item.title || '未命名素材') + '</strong><em>' + esc(item.category_name || item.category || '') + '</em></div>' +
          '<p>' + esc(item.reusable_pattern || item.content || '暂无内容') + '</p>' +
          '<div class="material-card-meta">' + stateBadge + assetBadge + tags + (item.updated_at ? '<span>' + esc(fmtTime(item.updated_at)) + '</span>' : '') + '</div>' +
        '</article>';
      }).join('');
    },

    async focusItem(item, options = {}) {
      if (item) {
        this.selectedCategory = item.category || this.selectedCategory;
        this.selectedId = item.id || this.selectedId;
      }
      this.showArchived = !!options.showArchived;
      const modal = $id('modal-config');
      if (modal) modal.classList.remove('hidden');
      $$('.settings-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.settingsTab === 'materials'));
      $$('.settings-page').forEach(page => page.classList.toggle('active', page.dataset.settingsPage === 'materials'));
      const archiveToggle = $id('material-archive-toggle');
      if (archiveToggle) {
        archiveToggle.setAttribute('aria-pressed', String(this.showArchived));
        archiveToggle.classList.toggle('active', this.showArchived);
      }
      if ($id('material-search')) $id('material-search').value = '';
      await this.load(true);
      if (this.selectedId) this.openItem(this.selectedId);
      if (options.mode === 'bind') {
        const bindBox = $id('material-bind-characters')?.closest('.material-bind-grid') || $id('material-bind-characters')?.closest('.material-editor-block');
        if (bindBox) bindBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
        const firstBind = $id('material-bind-characters');
        if (firstBind) firstBind.focus();
      }
      const statusText = options.status || (options.mode === 'bind' ? '已打开素材绑定。绑定只影响复用检索，不覆盖小说事实。' : '已打开素材，可继续编辑、归档或复用。');
      this.setStatus(statusText, 'ok');
    },

    async openAfterImport(item, options = {}) {
      await this.focusItem(item, {
        ...options,
        showArchived: false,
        status: options.status || '素材已进入素材处理中心，可继续编辑、归档或复用。',
      });
    },

    bindingValues(id) {
      const el = $id(id);
      return this.splitLines(el ? el.value : '');
    },

    bindingRecordText(records, type) {
      return (Array.isArray(records) ? records : [])
        .filter(item => item?.target?.type === type)
        .map(item => item.target.label || item.target.id || item.target.chapter || item.target.scene || item.target.path || '')
        .map(text => String(text || '').trim())
        .filter(Boolean)
        .join('\n');
    },

    bindingsFromEditor(materialId) {
      const note = ($id('material-bind-notes')?.value || '').trim();
      const records = [];
      this.bindingValues('material-bind-characters').forEach(name => {
        records.push({ materialId, target: { type: 'character', id: name, label: name }, usage: 'reference', note });
      });
      this.bindingValues('material-bind-chapters').forEach(chapter => {
        const label = /^\d+$/.test(chapter) ? ('第' + chapter + '章') : chapter;
        records.push({ materialId, target: { type: 'chapter', id: chapter, chapter, label }, usage: 'reference', note });
      });
      this.bindingValues('material-bind-scenes').forEach(scene => {
        records.push({ materialId, target: { type: 'scene', id: scene, scene, label: scene }, usage: 'reference', note });
      });
      return records;
    },

    renderBindings(records) {
      const items = Array.isArray(records) ? records : [];
      const chars = $id('material-bind-characters');
      if (chars) chars.value = this.bindingRecordText(items, 'character');
      const chapters = $id('material-bind-chapters');
      if (chapters) chapters.value = this.bindingRecordText(items, 'chapter');
      const scenes = $id('material-bind-scenes');
      if (scenes) scenes.value = this.bindingRecordText(items, 'scene');
      const notes = $id('material-bind-notes');
      if (notes) notes.value = items.find(item => item.note)?.note || '';
    },

    materialById(id) {
      return (this.items || []).find(item => item.id === id) || null;
    },

    async fetchMaterialById(id) {
      const materialId = String(id || '').trim();
      if (!materialId) return null;
      const params = new URLSearchParams({ id: materialId, includeArchived: '1' });
      const data = await this.requestJSON('/api/materials?' + params.toString());
      if (!data.ok) throw new Error(data.error || '素材不存在');
      return data.item || (data.items && data.items[0]) || null;
    },

    async openBoundMaterial(id) {
      const materialId = String(id || '').trim();
      if (!materialId) return;
      let item = this.materialById(materialId);
      if (!item) item = await this.fetchMaterialById(materialId);
      if (!item) throw new Error('素材不存在');
      await this.focusItem(item, {
        mode: 'bind',
        showArchived: !!item.archived_at,
        status: '已从绑定总览打开素材。',
      });
    },

    async loadBindingOverview() {
      const summary = $id('material-bindings-summary');
      const list = $id('material-bindings-list');
      this.bindingOverview = [];
      if (!summary || !list) return;
      if (!state.currentNovel) {
        summary.textContent = '选择小说项目后显示绑定关系。';
        list.innerHTML = '';
        return;
      }
      summary.textContent = '正在读取当前小说绑定...';
      try {
        const params = new URLSearchParams({ novelPath: state.currentNovel });
        const data = await this.requestJSON('/api/material-bindings?' + params.toString());
        if (!data.ok) throw new Error(data.error || '读取绑定失败');
        this.bindingOverview = data.items || [];
        this.renderBindingOverview();
      } catch (err) {
        summary.textContent = '绑定总览读取失败：' + err.message;
        list.innerHTML = '';
      }
    },

    targetLabel(record) {
      const target = record?.target || {};
      return target.label || target.id || target.chapter || target.scene || target.path || '未命名目标';
    },

    targetTypeLabel(type) {
      return type === 'character' ? '角色' : type === 'chapter' ? '章节' : type === 'scene' ? '场景' : '其他';
    },

    renderBindingOverview() {
      const summary = $id('material-bindings-summary');
      const list = $id('material-bindings-list');
      if (!summary || !list) return;
      const records = Array.isArray(this.bindingOverview) ? this.bindingOverview : [];
      if (!state.currentNovel) {
        summary.textContent = '选择小说项目后显示绑定关系。';
        list.innerHTML = '';
        return;
      }
      if (!records.length) {
        summary.textContent = '当前小说暂无素材绑定。';
        list.innerHTML = '';
        return;
      }
      const grouped = new Map();
      records.forEach(record => {
        const type = record?.target?.type || 'other';
        const label = this.targetLabel(record);
        const key = type + ':' + label;
        if (!grouped.has(key)) grouped.set(key, { type, label, records: [] });
        grouped.get(key).records.push(record);
      });
      const groups = [...grouped.values()].sort((a, b) => {
        const order = { character: 1, chapter: 2, scene: 3, other: 9 };
        return (order[a.type] || 9) - (order[b.type] || 9) || a.label.localeCompare(b.label, 'zh-Hans-CN');
      });
      summary.textContent = records.length + ' 条绑定 · ' + groups.length + ' 个目标';
      list.innerHTML = groups.map(group => {
        const items = group.records.map(record => {
          const material = this.materialById(record.material_id);
          const title = material?.title || record.material_title || record.material_id || '未知素材';
          const category = material?.category_name || record.material_category_name || material?.category || record.material_category || '';
          const archived = material?.archived_at || record.material_archived_at;
          const missing = record.material_exists === false;
          const note = record.note ? '<small>' + esc(record.note) + '</small>' : '';
          const badges = [category, archived ? '已归档' : '', missing ? '已缺失' : ''].filter(Boolean).join(' · ');
          return '<button class="material-binding-ref" type="button" data-binding-material-id="' + esc(record.material_id || '') + '">' +
            '<span>' + esc(title) + '</span>' +
            (badges ? '<em>' + esc(badges) + '</em>' : '') +
            note +
          '</button>';
        }).join('');
        return '<section class="material-binding-group">' +
          '<div class="material-binding-group-head"><span>' + esc(this.targetTypeLabel(group.type)) + '</span><strong>' + esc(group.label) + '</strong><em>' + group.records.length + '</em></div>' +
          '<div class="material-binding-refs">' + items + '</div>' +
        '</section>';
      }).join('');
    },

    async loadBindings(materialId) {
      const id = materialId || this.selectedId;
      this.currentBindings = [];
      this.renderBindings([]);
      if (!id) return;
      if (!state.currentNovel) {
        this.setStatus('选择小说项目后可保存绑定；绑定只影响复用检索，不覆盖小说事实。', 'warn');
        return;
      }
      const params = new URLSearchParams({ novelPath: state.currentNovel, materialId: id });
      try {
        const data = await this.requestJSON('/api/material-bindings?' + params.toString());
        if (!data.ok) throw new Error(data.error || '读取绑定失败');
        if (this.selectedId !== id) return;
        this.currentBindings = data.items || [];
        this.renderBindings(this.currentBindings);
      } catch (err) {
        if (this.selectedId !== id) return;
        this.setStatus('读取绑定失败：' + err.message, 'error');
      }
    },

    async saveBindings() {
      const id = $id('material-id').value.trim();
      if (!id) { toast('请先选择素材'); return; }
      if (!state.currentNovel) {
        this.setStatus('请先选择小说项目，再保存素材绑定。', 'warn');
        toast('请先选择小说项目');
        return;
      }
      const bindings = this.bindingsFromEditor(id);
      this.setStatus('正在保存素材绑定...', 'warn');
      try {
        const data = await this.requestJSON('/api/material-bindings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            novelPath: state.currentNovel,
            materialId: id,
            replaceMaterialBindings: true,
            bindings,
          }),
        });
        if (!data.ok) throw new Error(data.error || '绑定保存失败');
        this.currentBindings = data.items || [];
        this.renderBindings(this.currentBindings);
        await this.loadBindingOverview();
        const count = this.currentBindings.length;
        this.setStatus(count ? ('素材绑定已保存到当前小说（' + count + ' 条）。只影响复用检索，不覆盖小说事实。') : '该素材在当前小说下的绑定已清空。', 'ok');
        toast(count ? '✅ 素材绑定已保存' : '素材绑定已清空');
      } catch (err) {
        this.setStatus('绑定保存失败：' + err.message, 'error');
        toast('❌ 绑定保存失败');
      }
    },

    materialBodyText() {
      return ($id('material-pattern')?.value || $id('material-content')?.value || '').trim();
    },

    copyText(text, message) {
      if (!text) { toast('没有可复制的素材内容'); return; }
      navigator.clipboard.writeText(text).then(() => toast(message || '已复制素材')).catch(() => {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        toast(message || '已复制素材');
      });
    },

    copyCurrent() {
      this.copyText(this.materialBodyText(), '已复制素材');
    },

    insertCurrentToChat() {
      const text = this.materialBodyText();
      if (!text) { toast('没有可插入的素材内容'); return; }
      const input = $id('chat-input');
      if (!input) return;
      const sep = input.value.trim() ? '\n\n' : '';
      input.value = input.value + sep + text;
      ModeSwitcher.switchMode('chat');
      input.focus();
      toast('已插入聊天输入框');
    },

    renderAttachments(item) {
      const box = $id('material-attachments');
      if (!box) return;
      const files = (item && Array.isArray(item.attachments)) ? item.attachments : [];
      if (!files.length) {
        box.innerHTML = '<div class="material-attachment-empty">暂无附件</div>';
        return;
      }
      box.innerHTML = files.map(file => {
        const filePath = file.path || '';
        const isImage = file.kind === 'image' || String(file.mime || '').startsWith('image/');
        const url = '/api/raw?path=' + encodeURIComponent(filePath);
        const thumb = isImage ? '<img class="material-attachment-thumb" src="' + url + '" alt="" loading="lazy" />' : '<div class="material-attachment-thumb file">' + esc((file.kind || 'file').slice(0, 4)) + '</div>';
        const size = file.size ? Math.max(1, Math.round(file.size / 1024)) + ' KB' : '';
        return '<div class="material-attachment-item">' + thumb + '<div class="material-attachment-main"><strong>' + esc(file.name || '附件') + '</strong><span>' + esc([file.kind || 'file', size].filter(Boolean).join(' · ')) + '</span></div><div class="material-attachment-actions"><button class="btn-mini" type="button" data-material-open-asset="' + esc(filePath) + '">打开</button></div></div>';
      }).join('');
    },

    clearEditor() {
      this.selectedId = '';
      ['material-id','material-title','material-content','material-pattern','material-scenes','material-tags','material-risk','material-source','material-bind-characters','material-bind-chapters','material-bind-scenes','material-bind-notes'].forEach(id => {
        const el = $id(id);
        if (el) el.value = '';
      });
      this.renderList();
      const sel = $id('material-category');
      if (sel) sel.value = this.selectedCategory || sel.value;
      this.renderAttachments(null);
      ['material-copy-pattern','material-insert-chat','material-bind-save'].forEach(id => { const btn = $id(id); if (btn) btn.disabled = true; });
      const del = $id('material-delete');
      if (del) {
        del.disabled = true;
        del.textContent = '归档素材';
      }
      const restore = $id('material-restore');
      if (restore) {
        restore.hidden = true;
        restore.disabled = true;
      }
    },

    openItem(id) {
      const item = this.items.find(x => x.id === id);
      if (!item) return;
      this.selectedId = id;
      $id('material-id').value = item.id || '';
      $id('material-category').value = item.category || this.selectedCategory || '';
      $id('material-title').value = item.title || '';
      $id('material-content').value = item.content || '';
      $id('material-pattern').value = item.reusable_pattern || '';
      $id('material-scenes').value = this.joinLines(item.applicable_scenes);
      $id('material-tags').value = this.joinLines(item.tags);
      $id('material-risk').value = item.risk_notes || '';
      $id('material-source').value = item.source || '';
      this.renderAttachments(item);
      this.loadBindings(id);
      ['material-copy-pattern','material-insert-chat','material-bind-save'].forEach(id => { const btn = $id(id); if (btn) btn.disabled = false; });
      const del = $id('material-delete');
      if (del) {
        del.disabled = !!item.archived_at;
        del.textContent = '归档素材';
      }
      const restore = $id('material-restore');
      if (restore) {
        restore.hidden = !item.archived_at;
        restore.disabled = !item.archived_at;
      }
      this.renderList();
    },

    collectEditor() {
      const id = $id('material-id').value.trim();
      const existing = this.items.find(x => x.id === id) || {};
      return {
        id,
        category: $id('material-category').value || this.selectedCategory,
        title: $id('material-title').value.trim(),
        content: $id('material-content').value.trim(),
        reusable_pattern: $id('material-pattern').value.trim(),
        applicable_scenes: this.splitLines($id('material-scenes').value),
        tags: this.splitLines($id('material-tags').value),
        risk_notes: $id('material-risk').value.trim(),
        source: $id('material-source').value.trim(),
        attachments: existing.attachments || [],
        novelPath: state.currentNovel || '',
      };
    },

    async remove() {
      const id = $id('material-id').value.trim();
      if (!id) return;
      if (!confirm('确认归档这个素材吗？附件会保留，可在归档视图恢复。')) return;
      this.setStatus('正在归档素材...', 'warn');
      const del = $id('material-delete');
      const restore = $id('material-restore');
      if (del) del.disabled = true;
      if (restore) restore.disabled = true;
      try {
        const data = await this.requestJSON('/api/materials?id=' + encodeURIComponent(id), { method: 'DELETE', timeoutMs: 15000 });
        if (!data.ok) throw new Error(data.error || '归档失败');
        toast('素材已归档。');
        await this.load(true);
        this.clearEditor();
        this.setStatus('素材已归档。可在归档视图恢复。', 'ok');
      } catch (err) {
        this.setStatus('归档失败：' + err.message, 'error');
        toast('归档失败');
        if (del) del.disabled = false;
        if (restore) restore.disabled = true;
      }
    },

    async restore() {
      const id = $id('material-id').value.trim();
      if (!id) return;
      this.setStatus('正在恢复素材...', 'warn');
      const restore = $id('material-restore');
      const del = $id('material-delete');
      if (restore) restore.disabled = true;
      if (del) del.disabled = true;
      try {
        const data = await this.requestJSON('/api/materials/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
          timeoutMs: 15000,
        });
        if (!data.ok) throw new Error(data.error || '恢复失败');
        this.showArchived = false;
        const archiveToggle = $id('material-archive-toggle');
        if (archiveToggle) {
          archiveToggle.setAttribute('aria-pressed', 'false');
          archiveToggle.classList.remove('active');
        }
        if (data.item) {
          this.selectedCategory = data.item.category || this.selectedCategory;
          this.selectedId = data.item.id || id;
        }
        toast('素材已恢复。');
        this.renderCategories();
        this.renderCategorySelect();
        await this.load(true);
        if (this.selectedId) this.openItem(this.selectedId);
        this.setStatus('素材已恢复，已回到可复用素材列表。', 'ok');
      } catch (err) {
        this.setStatus('恢复失败：' + err.message, 'error');
        toast('恢复失败');
        if (restore) restore.disabled = false;
        if (del) del.disabled = true;
      }
    },

    async save() {
      const payload = this.collectEditor();
      if (!payload.content && !payload.reusable_pattern) {
        toast('素材内容或可复用模式至少填写一项');
        return;
      }
      this.setStatus('正在保存素材...', 'warn');
      try {
        const data = await this.requestJSON('/api/materials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!data.ok) throw new Error(data.error || '保存失败');
        this.selectedCategory = data.item.category || this.selectedCategory;
        this.selectedId = data.item.id;
        this.renderCategories();
        this.renderCategorySelect();
        await this.loadItems();
        this.openItem(this.selectedId);
        this.setStatus('素材已保存到全局素材库。', 'ok');
        toast('✅ 素材已保存');
      } catch (err) {
        this.setStatus('保存失败：' + err.message, 'error');
        toast('❌ 素材保存失败');
      }
    },

    parseImportText(raw) {
      const text = String(raw || '').trim();
      if (!text) return [];
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === 'object') return parsed.items || [parsed];
      } catch { /* plain text */ }
      return [{
        category: this.selectedCategory || 'auto',
        title: text.slice(0, 28) || '手动导入素材',
        content: text,
        reusable_pattern: '',
      }];
    },

    async importText() {
      const raw = $id('material-import-text').value;
      const items = this.parseImportText(raw);
      if (!items.length) { toast('请先粘贴素材'); return; }
      this.setStatus('正在导入素材...', 'warn');
      try {
        const data = await this.requestJSON('/api/inspiration/materials/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'material_center',
            novelPath: state.currentNovel || '',
            tags: ['素材中心'],
            items: items.map(item => ({ category: item.category || this.selectedCategory || 'auto', ...item })),
          }),
        });
        if (!data.ok) throw new Error(data.error || '导入失败');
        if (data.items && data.items[0]) {
          this.selectedCategory = data.items[0].category || this.selectedCategory;
          this.selectedId = data.items[0].id || '';
        }
        $id('material-import-text').value = '';
        this.renderCategories();
        this.renderCategorySelect();
        await this.loadItems();
        if (this.selectedId) this.openItem(this.selectedId);
        this.setStatus('已导入 ' + (data.count || 0) + ' 条素材。', 'ok');
        toast('✅ 已导入素材');
      } catch (err) {
        this.setStatus('导入失败：' + err.message, 'error');
        toast('❌ 素材导入失败');
      }
    },

    bindEvents() {
      const cats = $id('material-category-list');
      if (cats) cats.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-material-category]');
        if (!btn) return;
        this.selectedCategory = btn.dataset.materialCategory;
        this.selectedId = '';
        this.renderCategories();
        this.renderCategorySelect();
        this.clearEditor();
        try { await this.loadItems(); this.renderBindingOverview(); }
        catch (err) { this.setStatus('读取素材失败：' + err.message, 'error'); }
      });
      const list = $id('material-list');
      if (list) list.addEventListener('click', (e) => {
        const card = e.target.closest('[data-material-id]');
        if (card) this.openItem(card.dataset.materialId);
      });
      const attachments = $id('material-attachments');
      if (attachments) attachments.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-material-open-asset]');
        if (!btn) return;
        const filePath = btn.dataset.materialOpenAsset;
        if (filePath) window.open('/api/raw?path=' + encodeURIComponent(filePath), '_blank');
      });
      const bindingRefs = $id('material-bindings-list');
      if (bindingRefs) bindingRefs.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-binding-material-id]');
        if (!btn) return;
        try {
          await this.openBoundMaterial(btn.dataset.bindingMaterialId);
        } catch (err) {
          this.setStatus('打开绑定素材失败：' + err.message, 'error');
          toast('未找到绑定素材');
        }
      });
      const search = $id('material-search');
      if (search) search.oninput = () => {
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => this.loadItems().catch(err => this.setStatus('搜索失败：' + err.message, 'error')), 250);
      };
      const archiveToggle = $id('material-archive-toggle');
      if (archiveToggle) archiveToggle.onclick = () => {
        this.showArchived = !this.showArchived;
        archiveToggle.setAttribute('aria-pressed', String(this.showArchived));
        archiveToggle.classList.toggle('active', this.showArchived);
        this.load(true);
      };
      const refresh = $id('material-refresh');
      if (refresh) refresh.onclick = () => this.load(true);
      const add = $id('material-new');
      if (add) add.onclick = () => this.clearEditor();
      const save = $id('material-save');
      if (save) save.onclick = () => this.save();
      const copyBtn = $id('material-copy-pattern');
      if (copyBtn) copyBtn.onclick = () => this.copyCurrent();
      const insertBtn = $id('material-insert-chat');
      if (insertBtn) insertBtn.onclick = () => this.insertCurrentToChat();
      const bindSave = $id('material-bind-save');
      if (bindSave) bindSave.onclick = () => this.saveBindings();
      const clear = $id('material-clear');
      if (clear) clear.onclick = () => this.clearEditor();
      const remove = $id('material-delete');
      if (remove) remove.onclick = () => this.remove();
      const restore = $id('material-restore');
      if (restore) restore.onclick = () => this.restore();
      const importBtn = $id('material-import');
      if (importBtn) importBtn.onclick = () => this.importText();
    },
  };

  window.MaterialCenter = MaterialCenter;

  // ────────────────────────────────
  // 8. 设置中心：Agent Skills / MCP
  // ────────────────────────────────
  const SettingsManager = {
    selectedAgent: 'director',
    skills: [],
    mcp: null,
    data: null,
    bindings: { director: [], inspiration: [], explorer: [], writer: [], polisher: [] },
    agentLabels: { director: 'Director', inspiration: 'Inspiration', explorer: 'Explorer', writer: 'Writer', polisher: 'Polisher' },

    init() {
      this.loadBindings();
      this.loadBindingsFromServer();
      const refresh = $id('settings-skills-refresh');
      if (refresh) refresh.onclick = () => this.loadSkills(true);
      const search = $id('settings-skill-search');
      if (search) search.oninput = () => this.renderSkills();
      const tabs = $id('settings-agent-tabs');
      if (tabs) {
        tabs.addEventListener('click', (e) => {
          const tab = e.target.closest('.settings-agent-tab');
          if (!tab) return;
          this.selectedAgent = tab.dataset.agent || 'director';
          $$('.settings-agent-tab').forEach(t => t.classList.toggle('active', t === tab));
          this.renderSkills();
        });
      }
      const list = $id('settings-skill-list');
      if (list) {
        list.addEventListener('change', (e) => {
          if (!e.target.matches('input[data-skill-bind]')) return;
          this.setBinding(e.target.dataset.skillBind, e.target.checked);
        });
        list.addEventListener('click', (e) => {
          const btn = e.target.closest('[data-skill-toggle]');
          if (!btn) return;
          this.toggleSkill(btn.dataset.dir, btn.dataset.enable === '1');
        });
      }
    },

    loadBindings() {
      try {
        const parsed = JSON.parse(localStorage.getItem('novel:agentSkillBindings') || '{}');
        this.bindings = normalizeAgentSkillBindings({ ...this.bindings, ...parsed });
      } catch { /* keep defaults */ }
    },

    async loadBindingsFromServer() {
      try {
        const res = await fetch('/api/agent-skills/bind');
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '读取失败');
        this.bindings = normalizeAgentSkillBindings(data.bindings);
        localStorage.setItem('novel:agentSkillBindings', JSON.stringify(this.bindings));
        this.renderSkills();
      } catch (err) {
        console.warn('[SettingsManager] Agent Skill 绑定读取失败，继续使用本地缓存:', err);
      }
    },

    async saveBindings() {
      this.bindings = normalizeAgentSkillBindings(this.bindings);
      localStorage.setItem('novel:agentSkillBindings', JSON.stringify(this.bindings));
      const res = await fetch('/api/agent-skills/bind', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bindings: this.bindings }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '保存失败');
      this.bindings = normalizeAgentSkillBindings(data.bindings);
      localStorage.setItem('novel:agentSkillBindings', JSON.stringify(this.bindings));
    },

    setBinding(skillName, enabled) {
      const key = this.selectedAgent;
      const next = new Set(this.bindings[key] || []);
      if (enabled) next.add(skillName);
      else next.delete(skillName);
      this.bindings[key] = Array.from(next).sort();
      this.renderSkills();
      this.saveBindings()
        .then(() => {
          toast(this.agentLabels[key] + ' Skill 绑定已更新');
          this.renderSkills();
        })
        .catch((err) => {
          toast('⚠️ 绑定已写入本地，后端保存失败: ' + err.message);
        });
    },

    showSkillLoading(text) {
      const list = $id('settings-skill-list');
      if (list) list.innerHTML = '<div class="settings-loading">' + esc(text || '扫描中...') + '</div>';
    },

    async loadSkills(force) {
      if (this.skills.length && !force) { this.renderSkills(); return; }
      this.showSkillLoading('扫描本机 Skills...');
      try {
        const res = await fetch('/api/skills');
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '扫描失败');
        this.data = data;
        this.skills = data.items || [];
        this.renderOverview();
        this.renderSkills();
      } catch (err) {
        this.showSkillLoading('Skill 扫描失败：' + err.message);
      }
    },

    async loadMcp(force) {
      if (this.mcp && !force) { this.renderMcp(); return; }
      try {
        const res = await fetch('/api/mcp');
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '扫描失败');
        this.mcp = data;
        this.renderMcp();
      } catch (err) {
        const list = $id('settings-mcp-list');
        if (list) list.innerHTML = '<div class="settings-loading">MCP 扫描失败：' + esc(err.message) + '</div>';
      }
    },

    renderOverview() {
      const o = (this.data && this.data.overview) || {};
      const summary = $id('settings-skills-summary');
      if (summary) summary.textContent = '共 ' + (o.unique || 0) + ' 个唯一 Skill，近期触发 ' + (o.active || 0) + ' 项 / ' + (o.totalHits || 0) + ' 次';
      const box = $id('settings-skill-overview');
      if (!box) return;
      box.innerHTML = [
        '<div><strong>' + (o.total || 0) + '</strong><span>总数</span></div>',
        '<div><strong>' + (o.active || 0) + '</strong><span>近期触发</span></div>',
        '<div><strong>' + (o.issues || 0) + '</strong><span>需检查</span></div>',
        '<div><strong>' + (o.budgetChars || 0) + '</strong><span>描述预算</span></div>',
      ].join('');
    },

    renderSkills() {
      const list = $id('settings-skill-list');
      if (!list) return;
      const q = (($id('settings-skill-search') && $id('settings-skill-search').value) || '').trim().toLowerCase();
      const bound = new Set(this.bindings[this.selectedAgent] || []);
      const items = this.skills.filter((item) => {
        const agent = item.agent || '';
        const visibleForAgent = !agent || agent === this.selectedAgent || agent === 'shared';
        if (!visibleForAgent) return false;
        if (!q) return true;
        return [item.name, item.source, item.label, item.desc, agent, item.file].join(' ').toLowerCase().includes(q);
      });
      if (!items.length) {
        list.innerHTML = '<div class="settings-loading">没有匹配的 Skill</div>';
        return;
      }
      list.innerHTML = items.slice(0, 120).map((item) => {
        const issues = item.issues || [];
        const autoBound = item.source === 'project-agent' && (item.agent === this.selectedAgent || item.agent === 'shared');
        const checked = autoBound || bound.has(item.name);
        const status = item.residue ? '残留' : item.disabled ? '停用' : autoBound ? '目录绑定' : '启用';
        const statusClass = item.residue ? 'warn' : item.disabled ? 'off' : 'on';
        const desc = item.desc || (item.residue ? '不是有效 Skill 目录' : '暂无描述');
        const toggleLabel = item.disabled ? '启用' : '停用';
        const canToggle = !item.residue && item.source !== 'project-agent';
        return '<article class="settings-skill-item ' + (item.disabled ? 'is-disabled' : '') + '">' +
          '<div class="settings-skill-main">' +
            '<label class="settings-skill-bind">' +
              '<input type="checkbox" data-skill-bind="' + esc(item.name) + '" ' + (checked ? 'checked ' : '') + ((item.residue || autoBound) ? 'disabled ' : '') + '/>' +
              '<span>' + esc(item.name) + '</span>' +
            '</label>' +
            '<span class="settings-skill-status ' + statusClass + '">' + status + '</span>' +
          '</div>' +
          '<p>' + esc(desc) + '</p>' +
          '<div class="settings-skill-meta">' +
            '<span>' + esc(item.label || item.source || 'local') + '</span>' +
            (item.file ? '<span>' + esc(item.file) + '</span>' : '') +
            '<span>触发 ' + (item.hits || 0) + '</span>' +
            (issues.length ? '<span class="skill-issue">' + esc(issues[0]) + '</span>' : '') +
          '</div>' +
          '<div class="settings-skill-actions">' +
            '<button class="btn-mini" type="button" data-skill-toggle data-dir="' + esc(item.dir || '') + '" data-enable="' + (item.disabled ? '1' : '0') + '" ' + (canToggle ? '' : 'disabled') + '>' + toggleLabel + '</button>' +
          '</div>' +
        '</article>';
      }).join('');
    },

    renderMcp() {
      const list = $id('settings-mcp-list');
      if (!list) return;
      const data = this.mcp;
      if (!data || !data.agents) {
        list.innerHTML = '<div class="settings-loading">等待扫描 MCP 目录...</div>';
        return;
      }
      const order = ['director', 'inspiration', 'explorer', 'writer', 'polisher', 'shared'];
      list.innerHTML = order.map((agent) => {
        const row = data.agents[agent] || { dir: '', files: [], tools: [] };
        const files = row.files || [];
        const tools = row.tools || [];
        const toolHtml = tools.length
          ? tools.map(tool => (
            '<div class="settings-mcp-tool">' +
              '<strong>' + esc(tool.name || '未命名工具') + '</strong>' +
              '<span>' + esc(tool.description || '无说明') + '</span>' +
              '<code>' + esc(tool.dir || '') + '</code>' +
              (tool.entry ? '<code>' + esc(tool.entry) + '</code>' : '') +
            '</div>'
          )).join('')
          : '<span>暂无可执行工具，直接在此目录新建 tool-name/tool.json。</span>';
        const fileText = files.length ? files.map(f => f.name).join('、') : '空目录';
        return '<div class="settings-mcp-item">' +
          '<div><strong>' + esc(this.agentLabels[agent] || 'Shared') + '</strong>' +
          '<span>' + esc(row.dir || '') + '</span>' +
          '<span>' + esc(fileText) + '</span>' +
          '<div class="settings-mcp-tools">' + toolHtml + '</div></div>' +
          '<em>' + (tools.length ? ('工具 ' + tools.length + ' 个') : (files.length ? ('文件 ' + files.length + ' 项') : '空目录')) + '</em>' +
        '</div>';
      }).join('');
    },

    async toggleSkill(dir, enable) {
      if (!dir) return;
      try {
        const res = await fetch('/api/skills/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dir, enable }),
        });
        const data = await res.json();
        if (!data.ok) { toast('❌ ' + (data.error || '操作失败')); return; }
        toast(enable ? '已启用 Skill' : '已停用 Skill');
        await this.loadSkills(true);
      } catch (err) {
        toast('❌ Skill 操作失败: ' + err.message);
      }
    },
  };

  // ────────────────────────────────
  // 9. 小说目录管理模块
  // ────────────────────────────────
  const NovelManager = {
    showCreateModal() {
      $id('modal-novel').classList.remove('hidden');
      $id('novel-name').focus();
    },

    async create() {
      const name = $id('novel-name').value.trim();
      if (!name) { toast('请输入书名'); return; }
      const author = $id('novel-author').value.trim() || '匿名';
      const desc = $id('novel-desc').value.trim();

      try {
        const res = await fetch('/api/novels/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ root: NOVELS_ROOT, name, author, desc }),
        });
        const data = await res.json();
        if (!data.ok) { toast('❌ ' + (data.error || '创建失败')); return; }

        const title = (data.meta && data.meta.title) || name;
        toast((data.created ? '✅ 已创建《' : '✅ 已打开《') + title + '》');
        $id('modal-novel').classList.add('hidden');
        $id('novel-name').value = '';
        $id('novel-author').value = '';
        $id('novel-desc').value = '';

        state.novelProjects = data.novels || [];
        state.currentNovel = data.path;
        FileTree.renderNovelSelector();
        Sessions.reloadForCurrentNovel();
        await FileTree.load(data.path);
        FileTree.updateWatchers();
        Editor.switchView('outline');
      } catch (err) {
        toast('❌ 创建失败: ' + err.message);
      }
    },

    showImportModal() {
      $id('modal-import').classList.remove('hidden');
      $id('import-path').focus();
    },

    async browseImportFolder() {
      if (window.fanboxDialog && window.fanboxDialog.selectFolder) {
        try {
          const result = await window.fanboxDialog.selectFolder({
            title: '选择已有小说项目文件夹',
            buttonLabel: '导入此文件夹',
          });
          if (!result.canceled && result.filePaths && result.filePaths[0]) {
            $id('import-path').value = result.filePaths[0];
          }
        } catch (err) {
          console.error('[NovelManager] browseImportFolder error:', err);
          toast('❌ 无法打开选择对话框');
        }
      } else {
        toast('⚠️ 当前环境不支持文件夹选择，请手动填写路径');
      }
    },

    async importProject() {
      const projectPath = $id('import-path').value.trim();
      if (!projectPath) { toast('请输入小说文件夹路径'); return; }
      const initStructure = $id('import-init-structure').checked;

      try {
        const res = await fetch('/api/novels/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: projectPath, initStructure }),
        });
        const data = await res.json();
        if (!data.ok) { toast('❌ ' + (data.error || '导入失败')); return; }

        toast(`✅ 已导入《${data.meta.title}》`);
        $id('modal-import').classList.add('hidden');
        $id('import-path').value = '';

        state.novelProjects = data.novels || [];
        state.currentNovel = data.path;
        FileTree.renderNovelSelector();
        Sessions.reloadForCurrentNovel();
        FileTree.load(data.path);
        FileTree.updateWatchers();
        Editor.switchView('outline');
      } catch (err) {
        toast('❌ 导入失败: ' + err.message);
      }
    },
  }

  // ────────────────────────────────
  // 9. 文件跟踪（Fanbox fs:changed 适配层）
  // ────────────────────────────────
  function setupFileTracking() {
    // 检测是否在 Electron 环境
    if (window.fanboxFs) {
      // Electron 桌面端：使用原生 IPC 文件监听
      window.fanboxFs.onChanged(({ dir, filename }) => {
        console.log('[FileTrack] changed:', dir, filename);
        FileTree.onFileChanged(dir, filename);
      });

      // 监听当前小说目录 + docs 根目录
      FileTree.updateWatchers();
      console.log('[FileTrack] Native IPC watcher enabled');
    } else {
      // 浏览器版：降级为轮询（每 5 秒检查一次）
      console.log('[FileTrack] Polling mode (no native IPC)');
      setInterval(() => {
        // 可以在这里做轻量级轮询
      }, 5000);
    }
  }

  // ────────────────────────────────
  // 10. 事件绑定 & 启动入口
  // ────────────────────────────────
  function bindEvents() {

    // --- 模型配置弹窗 ---
    ThemeManager.bind();
    ModalManager.init();

    $id('btn-config-model').onclick = () => openSettings('model');
    $id('btn-open-settings').onclick = () => openSettings('model');
    $id('modal-config-close').onclick = () => $id('modal-config').classList.add('hidden');
    $id('modal-config').onclick = (e) => {
      if (e.target === e.currentTarget) e.currentTarget.classList.add('hidden');
    }; // 点击遮罩关闭
    $id('cfg-save').onclick = () => {
      const activePage = $('.settings-page.active');
      const key = activePage ? activePage.dataset.settingsPage : 'model';
      if (key === 'author-memory') {
        AuthorMemorySettings.save();
        return;
      }
      if (key === 'materials') {
        MaterialCenter.save();
        return;
      }
      if (key === 'model') {
        ModelConfig.save();
        $id('modal-config').classList.add('hidden');
        return;
      }
      if (key === 'embedding') {
        EmbeddingConfig.save();
        return;
      }
      if (key === 'appearance') {
        toast('外观设置已保存');
        return;
      }
      toast('当前设置已自动保存');
    };
    $id('cfg-test').onclick = () => ModelConfig.test();
    $id('cfg-fetch-models').onclick = () => ModelConfig.fetchModels(false);
    $id('cfg-agent-fetch-models').onclick = () => ModelConfig.fetchModels(true);
    $id('embedding-rebuild-index').onclick = () => EmbeddingConfig.rebuildIndex();
    $$('input[name="cfg-embedding-provider"]').forEach(input => {
      input.onchange = () => {
        EmbeddingConfig.updateModeUI();
        if (input.value === 'local' && input.checked) EmbeddingConfig.checkLocalStatus();
      };
    });
    const embeddingLocalProject = $id('cfg-embedding-local-project');
    if (embeddingLocalProject) {
      embeddingLocalProject.onchange = () => {
        EmbeddingConfig.updateModeUI();
        if (document.querySelector('input[name="cfg-embedding-provider"]:checked')?.value !== 'third-party') {
          EmbeddingConfig.checkLocalStatus();
        }
      };
    }
    const embeddingModelPreset = $id('cfg-embedding-model-preset');
    if (embeddingModelPreset) embeddingModelPreset.onchange = () => EmbeddingConfig.updateModeUI();
    ModelConfig.bindModelList();
    $id('author-memory-refresh').onclick = () => AuthorMemorySettings.load(true);
    $id('author-memory-toggle-raw').onclick = () => AuthorMemorySettings.toggleRaw();
    MaterialCenter.bindEvents();
    $$('.settings-tab').forEach(tab => {
      tab.onclick = () => {
        const key = tab.dataset.settingsTab;
        setSettingsPage(key);
      };
    });

    $$('.welcome-action').forEach(btn => {
      btn.onclick = () => {
        const action = btn.dataset.welcomeAction;
        if (action === 'chapter') Workflow.openModal();
        if (action === 'import') NovelManager.showImportModal();
        if (action === 'settings') openSettings('model');
      };
    });

    // 模式切换
    $id('cfg-mode-unified').onchange = () => ModelConfig.switchMode('unified');
    $id('cfg-mode-agents').onchange = () => ModelConfig.switchMode('per-agent');

    // Agent tab 切换
    $id('cfg-agents-panel').querySelector('.cfg-agents-tabs').addEventListener('click', (e) => {
      const tab = e.target.closest('.cfg-agent-tab');
      if (!tab) return;
      ModelConfig.switchAgent(tab.dataset.agent);
    });

    // --- 工作流：章节生成 ---
    $id('btn-chapter-gen').onclick = () => Workflow.openModal();
    $id('wf-start').onclick = () => Workflow.start();
    $id('btn-workflow-stop').onclick = () => Workflow.stop();
    $id('wf-context').oninput = () => MaterialContextPreview.schedule('workflow');
    $id('wf-chapter').oninput = () => MaterialContextPreview.schedule('workflow');
    $id('wf-chapter').onchange = () => MaterialContextPreview.schedule('workflow');
    $id('btn-upload-file').onclick = () => FileAttach.importSelected();
    $id('human-review-approve').onclick = () => Workflow.submitReview(true);
    $id('human-review-reject').onclick = () => Workflow.submitReview(false);

    // --- QMD 记忆层 ---
    $id('memory-list').addEventListener('click', (e) => {
      const item = e.target.closest('.memory-item');
      if (!item) return;
      MemoryEditor.loadFile(item.dataset.file);
    });
    $id('memory-save-btn').onclick = () => MemoryEditor.save();
    $id('memory-toggle-raw').onclick = () => MemoryEditor.toggleRawMode();
    $$('.left-tab').forEach(tab => {
      tab.onclick = () => MemoryEditor.switchTab(tab.dataset.leftTab);
    });
    $id('character-add').onclick = () => CharacterManager.create();
    $id('character-refresh').onclick = () => CharacterManager.load();
    $id('character-reindex').onclick = () => CharacterManager.reindex();
    $id('character-search').oninput = () => CharacterManager.renderList();
    $id('character-list').addEventListener('click', (e) => {
      const card = e.target.closest('[data-character-key]');
      if (card) CharacterManager.open(card.dataset.characterKey);
    });

    // --- 全局模式切换器 ---
    $$('.mode-btn').forEach(btn => {
      btn.onclick = () => ModeSwitcher.switchMode(btn.dataset.mode);
    });
    $$('.asset-module-btn').forEach(btn => {
      btn.onclick = () => ModeSwitcher.switchMode(btn.dataset.mode);
    });
    $$('.asset-overview-card').forEach(btn => {
      btn.onclick = () => ModeSwitcher.switchMode(btn.dataset.overviewMode);
    });
    $id('agent-rework-send').onclick = () => AgentStagePanel.sendRework();
    $id('agent-stage-approve').onclick = () => AgentStagePanel.approveStage();
    $id('agent-stage-clear').onclick = () => AgentStagePanel.close();

    // --- 会话 ---
    $id('btn-new-chat').onclick = () => Sessions.create();

    // --- AI 对话输入 ---
    $id('btn-send').onclick = () => {
      if (state.isGenerating && state.abortController) {
        // 正在生成中 → 点击 = 停止生成
        state.abortController.abort();
      } else {
        Chat.send();
      }
    };
    $id('chat-input').oninput = () => MaterialContextPreview.schedule('chat');
    $id('chat-input').onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        Chat.send();
      }
    };
    $id('material-context-preview').addEventListener('change', (e) => {
      const input = e.target.closest('input[data-material-id]');
      if (input) MaterialContextPreview.toggle(input.dataset.scope || 'chat', input.dataset.materialId, input.checked);
    });
    $id('material-context-preview').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-material-preview-action]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      MaterialContextPreview.openMaterial(btn.dataset.scope || 'chat', btn.dataset.materialId, btn.dataset.materialPreviewAction === 'bind' ? 'bind' : 'detail');
    });
    $id('workflow-material-preview').addEventListener('change', (e) => {
      const input = e.target.closest('input[data-material-id]');
      if (input) MaterialContextPreview.toggle(input.dataset.scope || 'workflow', input.dataset.materialId, input.checked);
    });
    $id('workflow-material-preview').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-material-preview-action]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      MaterialContextPreview.openMaterial(btn.dataset.scope || 'workflow', btn.dataset.materialId, btn.dataset.materialPreviewAction === 'bind' ? 'bind' : 'detail');
    });

    // --- 工具栏 Tab 切换（预设系统提示词）---
    $$('.toolbar-tabs .tab').forEach(tab => {
      tab.onclick = () => {
        const toolKey = tab.dataset.tool;
        if (!toolKey || !TOOL_PROMPTS[toolKey]) return;

        $$('.toolbar-tabs .tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');

        // 切换系统提示词
        state.activeTool = toolKey;
        state.systemPrompt = TOOL_PROMPTS[toolKey].prompt;

        // 持久化当前选择
        localStorage.setItem('novel:activeTool', toolKey);

        // 更新输入框占位提示
        const input = $id('chat-input');
        if (toolKey === 'custom') {
          input.placeholder = '自由对话... (Enter 发送)';
        } else {
          const tp = TOOL_PROMPTS[toolKey];
          input.placeholder = `${tp.icon} ${tp.label}模式 · ${toolKey === 'memo' ? '整理角色设定、世界规则...' : toolKey === 'name' ? '描述需求，生成3-5个名字...' : toolKey === 'distill' ? '粘贴文本，提炼写作精华...' : '描述情节，拆解结构骨架...'} (Enter 发送)`;
        }

        toast(`${TOOL_PROMPTS[toolKey].icon} 已切换到「${TOOL_PROMPTS[toolKey].label}」模式`);
      };
    });

    // 聊天区不再展示模式标签，默认保持总控自由对话。
    state.activeTool = 'custom';
    state.systemPrompt = TOOL_PROMPTS.custom.prompt;
    localStorage.setItem('novel:activeTool', 'custom');
    const defaultChatInput = $id('chat-input');
    if (defaultChatInput) defaultChatInput.placeholder = '自由对话... (Enter 发送)';

    // --- 编辑器 Tab 切换 ---
    $$('.etab').forEach(tab => {
      tab.onclick = () => Editor.switchView(tab.dataset.view);
    });
    $id('graph-canvas').addEventListener('pointerdown', (e) => {
      const node = e.target.closest('.graph-node');
      if (!node) return;
      Editor.beginGraphDrag(e, node);
    });
    $id('graph-canvas').addEventListener('click', (e) => {
      const edge = e.target.closest('.graph-edge');
      if (edge) {
        Editor.selectGraphEdge(Number(edge.dataset.edgeIndex));
        return;
      }
      const node = e.target.closest('.graph-node');
      if (!node) return;
      if (node.dataset.dragged === '1') return;
      Editor.handleGraphNodePick({
        id: node.dataset.nodeId,
        title: node.dataset.nodeTitle,
        body: node.dataset.nodeBody,
        index: Number(node.dataset.nodeIndex),
        type: node.dataset.nodeType,
        characters: node.dataset.nodeCharacters,
        shape: node.dataset.nodeShape,
        color: node.dataset.nodeColor,
      });
    });
    $$('.graph-tool-btn[data-graph-tool]').forEach(btn => {
      btn.onclick = () => Editor.setGraphTool(btn.dataset.graphTool);
    });
    const graphAddToolbar = $id('graph-node-add-toolbar');
    if (graphAddToolbar) graphAddToolbar.onclick = () => Editor.addGraphNode();
    const graphAutoLayout = $id('graph-auto-layout');
    if (graphAutoLayout) graphAutoLayout.onclick = () => Editor.autoLayoutGraph();
    const graphFit = $id('graph-fit-view');
    if (graphFit) graphFit.onclick = () => Editor.fitGraphView();
    $id('graph-review-close').onclick = () => {
      $id('graph-review-bar').classList.add('hidden');
      $$('.graph-node').forEach(node => node.classList.remove('selected'));
      if (Editor._graphCy) Editor._graphCy.nodes().unselect();
      const list = $id('graph-edge-list');
      if (list) list.innerHTML = '';
      Editor._linkSourceId = '';
      Editor.syncGraphToolButtons();
      Editor.cancelGraphPatch();
    };
    const graphExport = $id('graph-export-drawio');
    if (graphExport) graphExport.onclick = () => Editor.exportDrawio();
    const graphImport = $id('graph-import-drawio');
    if (graphImport) graphImport.onclick = () => Editor.importDrawio();
    const graphNodeAdd = $id('graph-node-add');
    if (graphNodeAdd) graphNodeAdd.onclick = () => Editor.addGraphNode();
    const graphEdgeAdd = $id('graph-edge-add');
    if (graphEdgeAdd) graphEdgeAdd.onclick = () => Editor.addGraphEdge();
    const graphNodeSave = $id('graph-node-save');
    if (graphNodeSave) graphNodeSave.onclick = () => Editor.saveSelectedGraphNode();
    const graphNodeDelete = $id('graph-node-delete');
    if (graphNodeDelete) graphNodeDelete.onclick = () => Editor.deleteSelectedGraphNode();
    const graphPatchCancel = $id('graph-patch-cancel');
    if (graphPatchCancel) graphPatchCancel.onclick = () => Editor.cancelGraphPatch();
    const graphPatchApply = $id('graph-patch-apply');
    if (graphPatchApply) graphPatchApply.onclick = () => Editor.applyGraphPatch();
    $id('graph-ai-apply').onclick = () => {
      const title = $id('graph-inspector-title').textContent;
      if (!title || title === '图谱编辑') { toast('先选中一个图谱节点'); return; }
      Editor.previewGraphPatch();
    };

    // --- 文件目录树操作 ---
    $id('ft-btn-new-novel').onclick = () => NovelManager.showCreateModal();
    $id('ft-btn-import').onclick = () => NovelManager.showImportModal();
    $id('ft-btn-refresh').onclick = () => FileTree.load(state.cwd);
    $id('ft-btn-toggle').onclick = () => {
      document.getElementById('app').classList.toggle('files-collapsed');
    };
    $id('ft-btn-home').onclick = () => FileTree.load(state.currentNovel || DEFAULT_CWD);
    $id('ft-btn-up').onclick = () => FileTree.goUp();
    $id('ft-btn-search').onclick = () => SearchPanel.open();
    $id('search-close').onclick = () => SearchPanel.close();
    $id('search-close-x').onclick = () => SearchPanel.close();
    $id('modal-search').onclick = (e) => {
      if (e.target === e.currentTarget) e.currentTarget.classList.add('hidden');
    };
    $id('search-scope').onchange = () => SearchPanel.updateRootLabel();
    $id('search-run').onclick = () => SearchPanel.run();
    $id('search-input').onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        SearchPanel.run();
      } else if (e.key === 'Escape') {
        SearchPanel.close();
      }
    };
    $id('search-results').addEventListener('click', (e) => {
      const item = e.target.closest('.search-result');
      if (!item) return;
      SearchPanel.activateResult(item);
    });

    // --- 小说项目选择器 ---
    $id('novel-select').onchange = (e) => {
      const path = e.target.value;
      if (path) FileTree.selectNovel(path);
    };
    $id('novel-selector-refresh').onclick = () => FileTree.loadNovels();

    // --- 新建小说确认 ---
    $id('novel-create-btn').onclick = () => NovelManager.create();

    // --- 导入小说 ---
    $id('import-browse-btn').onclick = () => NovelManager.browseImportFolder();
    $id('import-confirm-btn').onclick = () => NovelManager.importProject();
    $id('import-path').onkeydown = (e) => {
      if (e.key === 'Enter') NovelManager.importProject();
    };

    // --- 编辑器保存 ---
    $id('btn-save').onclick = () => Editor.save();
    $id('editor-close').onclick = () => WorkspaceDock.closeCurrent();
    $id('btn-fullscreen').onclick = () => {
      $id('panel-editor').classList.toggle('fullscreen');
    };

    // --- 快捷键 ---
    document.addEventListener('keydown', (e) => {
      // Ctrl+B: 折叠/展开会话栏
      if ((e.ctrlKey || e.metaKey) && e.key === 'b') {
        e.preventDefault();
        document.getElementById('app').classList.toggle('sessions-collapsed');
      }
      // Ctrl+S: 保存当前文件
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        Editor.save();
      }
      // Escape: 关闭弹窗
      if (e.key === 'Escape') {
        $$('.modal-overlay').forEach(m => m.classList.add('hidden'));
      }
    });
  }

  // ────────────────────────────────
  // 启动！
  // ────────────────────────────────
  async function boot() {
    console.log('[NovelAgent UI] Booting...');
    ThemeManager.init();
    ModelConfig.load();
    EmbeddingConfig.load();
    ImgPreview.init();
    MaterialContextPreview.init();
    AgentStagePanel.init();
    WorkspaceDock.mountUtilityActions();
    MemoryEditor.mountPanel();
    LayoutResizer.init();
    SettingsManager.init();
    await FileTree.loadNovels();
    Sessions.init();
    await FileTree.load(state.currentNovel || DEFAULT_CWD);
    if (state.currentNovel) {
      await Editor.switchView('outline');
    } else {
      Editor.showOverview();
    }
    setupFileTracking();              // 设置文件跟踪监听
    bindEvents();                     // 绑定所有事件
    console.log('[NovelAgent UI] Ready.');
  }

  // DOM Ready 后启动
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

})();
