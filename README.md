# Novel-Agent

Novel-Agent 是一个面向长篇小说创作的本地多 Agent 写作工作台。

它不是普通的 AI 网文生成器，也不是只提供编辑器和发布入口的小说平台。它更像一个“小说生产驾驶舱”：把作品设定、章节正文、人物档案、世界记忆、读者偏好分析、素材库、图谱画布、章节生成工作流和 Agent 技能系统放在同一个本地项目里，让一本长篇小说可以被持续维护、逐章生成、反复校验，而不是每次都从一段提示词重新开始。

## 项目定位

Novel-Agent 的核心目标是解决长篇小说 AI 创作里最难的几个问题：

- 前后文容易丢，写到后面人物和设定崩掉。
- 普通聊天式写作没有稳定工作流，模型经常直接给正文，缺少章纲、审核、修改和确认。
- 多个小说项目的资料、对话、记忆混在一起，越写越乱。
- 灵感、拆文、素材、文风和章节正文没有形成资产沉淀。
- 大纲、卷纲、人物关系和情节推进只是一堆文本，无法像真正的项目图谱一样管理。
- 不同 Agent 的能力、Skill 和 MCP 工具看不见、改不动、难维护。

所以本项目的设计不是“让模型一次性帮你写一章”，而是把小说创作拆成可管理的资产和流程：

```text
作者设定/素材输入
  -> 总控分析
  -> Inspiration 提炼灵感与读者看点
  -> Director 判断类型、受众、主线目的和风险
  -> Explorer 设计章纲与具体写法
  -> Writer 生成正文
  -> Polisher 去 AI 味、审查节奏和连续性
  -> 人工确认
  -> 写入当前小说资产
```

## 核心特点

### 1. 本地优先，小说资产归你自己

Novel-Agent 默认把新建小说放在：

```text
novel-agent/novel/
```

每本小说使用独立目录，默认结构是：

```text
当前小说/
  作品设定/
  章节正文/
  角色档案/
```

这意味着小说正文、设定、图谱、角色档案和连续性文件都在你自己的硬盘上，不依赖某个平台的云端草稿箱。你可以用 Git 管理，也可以直接用其他编辑器打开。

### 2. 多 Agent 工作流，而不是单个聊天框

普通 AI 写作工具通常是“用户发一句，模型回一段”。Novel-Agent 使用 PocketFlow 风格的显式工作流，把不同职责拆给不同 Agent：

- `Inspiration`：分析素材、拆文、读者爽点、题材看点和可复用技法。
- `Director`：总控方向，判断题材、受众、主线目的、节奏风险和设定冲突。
- `Explorer`：负责章纲、情节推进、场景目标和每段应该怎么写。
- `Writer`：按章纲生成正文，选择合适文风技能，避免偷懒式概述。
- `Polisher`：做去 AI 味、节奏修正、连续性审查和读者体验检查。

工作流中有人工确认点。Agent 不是一口气把结果写死，而是可以在关键阶段暂停，让你查看临时结果、圈选不满意的部分，再让对应 Agent 继续修改。

### 3. 一章一章写，服务长篇连载

项目默认思路不是“一次生成整本书”，而是先建立作品设定、总体大纲、卷纲、人物关系和世界记忆，然后按章节推进。

章节生成目标是长篇网文常见长度，约 4500-5000 字一章。章纲阶段不仅给出剧情点，还要说明每一段具体应该怎么写，例如：

- 哪里用旁白推进。
- 哪里用人物对话制造冲突。
- 哪里用环境描写压氛围。
- 哪里需要细节描写。
- 哪里是人物心理旁白。
- 这一段要写出什么感觉。
- 哪些词不能直接说出来，避免模型偷懒。

例如“写得暧昧一点”不是让正文直接出现“暧昧”这个词，而是要求 Writer 用动作、停顿、视线、距离和误会去呈现。

### 4. QMD 记忆层，避免全量粗暴投喂

长篇小说最怕模型拿不到该拿的信息，或者拿到太多不该拿的信息。Novel-Agent 使用 QMD 记忆层和项目内 lite 检索，把角色、时间线、伏笔、场景状态和连续性规则拆开管理。

核心思想是：

- 总控可以看更完整的项目资产。
- Explorer/Writer 只拿当前章节需要的上下文。
- 不该提前暴露的真相、反转和隐藏设定可以隔离。
- Director 负责检查人物 OOC、时间错乱、地点错乱、未知信息泄露等问题。

这和普通“把前文全部塞进提示词”的写法不同，更适合长篇小说的持续生成。

### 5. Skill 和 MCP 按 Agent 隔离，可直接看、直接改

项目把每个 Agent 的能力放在可见目录里：

```text
skills/
  director/
  explorer/
  inspiration/
  writer/
  polisher/
  shared/

mcp/
  director/
  explorer/
  inspiration/
  writer/
  polisher/
  shared/
```

每个技能都是独立文件夹，例如：

```text
skills/director/genre-audience-radar/SKILL.md
skills/writer/micro-event-renderer/SKILL.md
skills/polisher/anti-ai/SKILL.md
```

这样做的好处是：你可以直接打开目录，看到每个 Agent 到底有哪些能力，也可以修改某个 Agent 的技能，而不是在一大段系统提示词里找半天。

### 6. 图谱画布，不只是文本大纲

Novel-Agent 内置大纲图、情节图谱和人物关系图方向的工作台。它不是单纯把 Markdown 列表显示出来，而是逐步向真正的图编辑器靠拢：

- 节点可表示人物、事件、地点、伏笔、冲突、情绪。
- 节点之间可以连线。
- 可以调整颜色、形状和结构。
- 图谱可同步为 Agent 可读的文字/JSON 数据。
- 后续可和 draw.io 兼容格式联动。

这让大纲不再只是“写在文档里的一段话”，而是能被点击、修改、关联和回写的小说资产。

### 7. 全局素材库和作者长期偏好

Novel-Agent 区分三类东西：

- 当前小说事实：人物、地点、时间线、章节正文。
- 作者长期偏好：你喜欢的节奏、文风、禁忌、修改习惯。
- 全局素材库：拆文结果、对话技巧、情绪用词、描写方法、人物反应、冲突桥段。

全局素材库可以跨小说复用，但不会直接覆盖当前小说事实。Writer 可以引用技法，Director 仍要检查事实。

### 8. 支持第三方模型和本地向量方案

模型配置支持统一模式和分 Agent 配置。你可以让不同 Agent 用不同模型，也可以接中转站、第三方 API 或本地服务。

向量模型设置也区分：

- `hash`：低成本 fallback，适合轻量本地检索。
- `local`：本地 sentence-transformers 或模型路径。
- `api`：第三方向量模型接口。
- 外部 QMD/hammercui：可作为更强检索后端，不可用时回落到项目内 lite 检索。

这对低配电脑更友好，不强制所有能力都在本机大模型上跑。

## 和其他小说平台有什么不同

| 对比对象 | 常见做法 | Novel-Agent 的不同 |
|---|---|---|
| 传统小说平台 | 重点是编辑、发布、签约、数据和读者运营 | Novel-Agent 重点是创作生产过程，不是发布平台 |
| 普通 AI 写作网站 | 一个聊天框或一个章节生成按钮 | 拆成 Inspiration、Director、Explorer、Writer、Polisher 的多 Agent 工作流 |
| 通用 AI 助手 | 依赖当前对话上下文，项目资产弱 | 每本小说有独立目录、角色档案、世界记忆、图谱和章节资产 |
| 单机码字软件 | 管理文本和大纲，AI 能力弱或没有 | AI 工作流、QMD 检索、Skill/MCP、图谱画布和模型路由是核心能力 |
| 知识库/RAG 工具 | 偏问答和资料检索 | 记忆层服务于小说连续性、人物状态、伏笔和章节生成 |
| 一次性网文生成器 | 输入设定后直接生成大量文本 | 强调章纲先行、人工确认、逐章生成、反复修改和资产沉淀 |
| 黑盒 AI 产品 | 能力藏在平台内部，用户无法改 | Skill/MCP 都是目录和文件，可直接查看、修改、扩展 |

一句话概括：

> 其他平台更像“写作页面”或“AI 代写入口”，Novel-Agent 更像“长篇小说项目管理 + 多 Agent 创作流水线 + 本地资产系统”。

## 当前能力

- 总控对话：基于当前选中小说读取上下文、角色档案、素材和作者偏好。
- PocketFlow 工作流：显式串联多 Agent，并在人类确认点暂停/恢复。
- 小说资产目录：新建小说默认在 `novel/` 下，按 `作品设定/`、`章节正文/`、`角色档案/` 组织。
- QMD 记忆层：支持角色、时间线、伏笔、连续性文件的轻量检索和外部 hammercui/QMD 回落。
- Skill/MCP 隔离：按 Agent 分目录存放，方便直接查看和修改。
- 图谱工作台：大纲图、情节图谱支持节点、连线、形状、颜色等可视化编辑。
- 全局素材库：本地运行时使用 `全局素材库/` 存放跨小说素材，默认不提交到 Git。
- 前端审计和 API smoke：内置基础回归检查脚本。

## 目录说明

```text
novel-agent/
  core/                 Python 多 Agent、PocketFlow、模型与 QMD 逻辑
  public/               前端页面、样式、浏览器端交互
  electron/             Electron 桌面端入口
  skills/               按 Agent 隔离的技能库
  mcp/                  按 Agent 隔离的 MCP 工具定义
  docs/                 示例小说资产与项目设计文档
  config.example.json   可提交的配置模板
```

本地运行产生的 `config.json`、`novel/`、`全局素材库/`、`output/`、`tmp/`、缓存目录和个人测试小说目录都已在 `.gitignore` 中排除。

## 启动

先安装依赖：

```bash
npm install
pip install -r requirements.txt
```

复制配置模板并填入自己的模型配置：

```bash
cp config.example.json config.json
```

启动后端：

```bash
python server.py
```

启动前端：

```bash
npm start
```

默认访问地址：

- 前端：http://127.0.0.1:4567/
- 后端：http://127.0.0.1:8000/health

Windows 桌面端也可以运行：

```bat
start-novel.bat
```

## 常用检查命令

```bash
python -m py_compile server.py core/engine/orchestrator.py core/engine/pocketflow_runtime.py core/engine/pocketflow_novel_flow.py core/models/provider.py
node --check public/app.js
node --check server.js
python -m unittest test_orchestrator.py
python -m pytest test_server.py -q
npm run smoke:api
npm run audit:frontend
```

提交前确认 `config.json` 没有进入 Git：

```bash
git check-ignore -v config.json
git status --short
```

## 适合谁使用

- 想长期写一本或多本长篇小说的人。
- 希望 AI 不只是代写，而是能参与拆文、章纲、正文、润色、连续性检查的人。
- 希望小说资产留在本地、可以 Git 管理的人。
- 希望自己能改 Agent 能力、Skill 和 MCP 工具的人。
- 对普通 AI 写作平台“一次性生成、不可控、难维护”不满意的人。

## 项目边界

Novel-Agent 当前不是发布平台，不处理签约、分发、付费阅读和读者运营。它关注的是小说从设定、素材、章纲、正文、润色到资产维护的生产过程。

它也不是完全自动写书机器。项目保留人工确认点，是因为长篇小说真正重要的东西不是“生成更多字”，而是人物不崩、伏笔不乱、节奏可控、风格稳定、作者能持续掌控作品。
