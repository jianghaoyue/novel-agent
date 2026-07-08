 # Novel-Agent 优化方案 v2

## 一、诊断结论：当前问题

当前 UI 被改成了通用「AI 写作助手」形态，丢失了项目原本的核心特色：

| 原设计特色 | 当前状态 | 风险 |
|---|---|---|
| 多 Agent 小说工作流（Director/Explorer/Writer/Polisher） | 前端只走单一 `/chat/stream` 直调 LLM | 后端 LangGraph 能力被浪费 |
| 模型分级调度（Agent 各自用不同模型） | 只有一个统一模型配置 | 成本高、无法按任务选模型 |
| QMD 记忆层（角色/时间线/钩子） | 无 UI 入口 | 信息隔离无法人工维护 |
| Fanbox Ripple Effect 文件状态闪烁 | 只保留监听，无视觉动效 | 文件改动无反馈 |
| Polisher Diff UI 去 AI 味批注 | 未接入前端 | 成稿优化能力缺失 |
| 人类中断审批（interrupt_before） | 无 UI 入口 | 无法在工作流中接管 |

**用户明确诉求：**
1. 右侧文件树要能「打开电脑里已有的小说文件夹」导入项目。
2. 设置里要能看见「其他 Agent 的模型选择」等配置。
3. 其余按设计文档（GEMINI.md / feature_list.json）恢复项目特色。

---

## 二、优化方向：从「通用助手」回归「多 Agent 小说工作流」

目标：保留 OpenWrite 四栏骨架的可用性，但把后端核心能力全部暴露到前端。

### 2.1 右侧目录树：升级为「小说项目管理器」

**现状**：只能浏览 `D:/novel/novel-agent/docs`，无法导入外部小说。

**改造方案**：
- 在文件树顶部增加 **「导入小说」** 按钮，支持选择本地任意文件夹。
- 导入时检测项目结构：
  - 若已有 `大纲/情节/草稿/成稿` 四层结构 → 直接加载。
  - 若无结构 → 提示「是否按 Novel-Agent 标准结构初始化？」并自动创建。
- 为每个导入的小说生成 `meta.json`（书名/作者/简介/章节数）。
- 文件树支持「小说列表」视图，多个小说项目可切换。
- 保留并强化 **Fanbox Ripple Effect**：文件被后端/外部修改时，节点高亮闪烁并自动刷新编辑器。

**新增/修改文件**：
- `server.js`：增加 `/api/import`（选择/读取本地文件夹）、`/api/novels`（列出已导入小说）。
- `public/app.js`：`FileTree` 模块重构，支持小说项目切换与 Ripple 动效。
- `public/style.css`：强化 `.tree-node.ripple-update` 动画。

---

### 2.2 模型配置：从「单一模型」升级为「分 Agent 模型路由」

**现状**：`config.json` 中已有 `agent_models` 分级策略，但前端只暴露一个通用模型。

**改造方案**：
- 设置弹窗分为两档：
  - **快速模式**：所有 Agent 共用一个模型（当前 UI 行为）。
  - **专家模式**：按 Agent 独立配置 provider / model / temperature / key / url。
- 每个 Agent 的模型输入框旁提供 **「获取模型列表」** 按钮，支持按 Key+URL 浏览选择。
- 前端保存后，把 `agent_models` 写到后端 `config.json` 或运行时覆盖。
- 后端 `/generate/start` 和 `/chat/stream` 都支持接收 `agent_llm_configs` 覆盖配置。

**新增/修改文件**：
- `public/index.html`：模型配置弹窗增加「快速/专家」切换 + Agent 列表。
- `public/app.js`：`ModelConfig` 模块重构为 `AgentModelConfig`。
- `server.py`：`ChatRequest` / `StartGenerationRequest` 增加 `agent_llm_configs` 字段；`provider.py` 支持按 Agent 覆盖。

---

### 2.3 工作流面板：把 LangGraph 多 Agent 流程可视化

**现状**：前端只有自由对话，后端 `/generate/start` / `/generate/status` / `/generate/resume` 无人使用。

**改造方案**：
- 在 AI 对话区顶部工具栏增加 **「章节生成」** 模式（与自由/备忘/起名等并列）。
- 点击后弹出「章节任务卡」：填写章节号、上下文、人类偏好。
- 调用 `/api/v1/generate/start` 启动工作流。
- 新增工作流进度条：
  - `director_init` → `explorer` → `director_eval_plot` → `writer` → `polisher` → `director_final_review`
- 在人类中断节点（`director_eval_plot`、`director_final_review`）弹出审批卡片：
  - 显示 Agent 产出（情节提案 / 草稿 / 成稿 / 批注）。
  - 提供「通过 / 驳回 / 修改意见」按钮。
  - 驳回后调用 `/api/v1/generate/resume` 带回反馈继续循环。
- 保留并复用 SSE 打字机效果，展示每个 Agent 的实时输出。

**新增/修改文件**：
- `public/index.html`：增加工作流审批弹窗、进度条组件。
- `public/app.js`：新增 `Workflow` 模块，轮询 `/generate/status` + 调用 `/generate/resume`。
- `server.py`：把流式产物（`plot_proposals` / `draft_scene` / `polished_scene`）也写入状态或 SSE 推送。

---

### 2.4 QMD 记忆层编辑器：实现信息隔离的人工维护

**现状**：`core/memory/mock_data/` 下有 JSON，但前端无入口，无法维护角色/时间线/钩子。

**改造方案**：
- 在左侧会话栏或文件树上方增加 **「记忆层」** 面板。
- 可编辑三个结构化文件：
  - `character_models.json`（角色模型）
  - `timeline_summary.json`（时间线摘要）
  - `active_hooks.json`（活跃钩子）
- 提供表单化编辑（比直接改 JSON 更友好），并保留原 JSON 文件读写。
- 在「章节生成」时，自动把 QMD 内容注入 Task Card，实现 Forbidden Knowledge 信息隔离。

**新增/修改文件**：
- `public/index.html`：新增记忆层抽屉/面板。
- `public/app.js`：新增 `MemoryLayer` 模块，调用 `/api/read` / `/api/write` 读写 JSON。
- `core/engine/orchestrator.py`：已支持 QMD 注入，无需大改。

---

### 2.5 Polisher Diff UI 回归：去 AI 味批注

**现状**：后端 `PolisherAgent` 已输出 `annotations`，前端未渲染。

**改造方案**：
- 当工作流运行到 `polisher` 节点后，在编辑器右侧显示批注列表。
- 每条批注包含：位置、原文、建议修改、修改类型（AI 味 / 冗余 / 逻辑 / 风格）。
- 提供「采纳 / 忽略 / 全部采纳」按钮，修改后自动写回 `成稿/chapter_X.md`。
- 在编辑器文本上高亮对应段落（可 hover 查看批注）。

**新增/修改文件**：
- `public/style.css`：增加批注高亮、侧边批注栏样式。
- `public/app.js`：`Editor` 模块增加 `renderAnnotations` 与 `applyAnnotation`。
- `core/agents/polisher.py`：确认输出格式稳定，必要时增加行号/片段定位。

---

### 2.6 工作区模式切换：统一入口

**改造方案**：
- 顶部增加全局模式切换器：
  - **自由对话**（当前）
  - **章节生成**（走 LangGraph 工作流）
  - **记忆编辑**（维护 QMD）
  - **文件管理**（导入/管理小说项目）
- 切换时动态调整四栏显示内容，避免信息过载。

---

## 三、实施优先级与工作量

按「用户诉求最强烈 → 项目特色回归 → 体验增强」排序：

| 优先级 | 任务 | 影响文件 | 预估改动量 | 验收标准 |
|---|---|---|---|---|
| P0 | 右侧导入外部小说文件夹 | `server.js`, `app.js`, `style.css` | 中 | 能选择本地小说目录并加载到文件树 |
| P0 | 分 Agent 模型配置 UI | `index.html`, `app.js`, `server.py`, `provider.py` | 中 | 每个 Agent 可独立选模型并保存 |
| P1 | 工作流可视化 + 人类中断 | `index.html`, `app.js`, `server.py` | 大 | 能启动章节生成并审批/驳回 |
| P1 | QMD 记忆层编辑器 | `index.html`, `app.js` | 中 | 能编辑角色/时间线/钩子 |
| P2 | Polisher Diff UI | `app.js`, `style.css`, `polisher.py` | 中 | 批注可采纳并写回成稿 |
| P2 | 模式切换器 | `index.html`, `app.js` | 小 | 四种模式入口清晰 |

---

## 四、推荐的首轮改动范围

建议先聚焦 **P0 + P1 工作流入口**，把项目从「聊天助手」拉回「Agent 写作系统」：

1. **文件树**：支持导入 + 小说项目切换 + Ripple 动效。
2. **模型配置**：增加「专家模式」按 Agent 配置。
3. **工具栏**：新增「章节生成」按钮，调用后端 `/generate/start`。
4. **工作流状态面板**：显示进度 + 中断审批弹窗。

完成后再迭代 QMD 编辑器与 Polisher Diff UI。

---

## 五、风险与注意事项

- **本地文件访问**：浏览器环境无法直接 `showDirectoryPicker` 在旧版浏览器/非 HTTPS 环境受限；Electron 环境可通过 `preload.js` 暴露 `dialog.showOpenDialog` 解决。需优先保证 Electron 桌面端体验，浏览器端降级为手动输入路径。
- **配置持久化**：分 Agent 配置建议保存到 `config.json`（或 `.novel-agent-config.json`），避免与仓库示例冲突。
- **状态同步**：工作流运行时间较长，前端轮询 `/generate/status` 建议 2~3 秒一次，避免请求风暴。
- **信息隔离**：QMD 编辑后必须让 `orchestrator._fetch_qmd_context()` 重新读取，确保 Task Card 拿到最新局部上下文。

---

*方案基于项目设计文档 GEMINI.md、feature_list.json、task.json 及当前代码状态整理。*
