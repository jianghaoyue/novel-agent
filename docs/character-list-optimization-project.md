# 人物列表优化项目

## 1. 项目定位

人物列表不是简单的角色清单，而是每本小说的角色资产中枢。

目标是把当前 `角色档案/*.json` 升级为可视化、可检索、可自动维护的角色灵魂模块，让 Explorer、Writer、Director 在生成章节时稳定读取人物事实，避免年龄、外貌、性格、记忆、关系和当前位置反复写错。

本项目优先服务选中的小说项目，但允许总控读取全局素材库中的人物塑造技法。

## 2. 当前问题

现有系统已经有 `角色档案` 目录和 QMD 角色模型入口，但还存在这些缺口：

- 角色只以聚合 JSON 方式编辑，缺少清晰的人物列表视图。
- 每个角色文件的字段没有统一 schema，后续 Agent 很难稳定检索。
- 章节生成后不会自动提取人物变化并更新角色档案。
- Writer 使用角色信息时没有区分固定设定、当前状态、近期记忆和未知信息。
- 角色关系、物品携带、当前位置、最近出场章节没有形成连续性检查。
- 全局素材库中的对话、情绪用词、描写方法尚未和角色写作联动。

## 3. 目录结构

每本小说保持三目录结构，不新增小说根目录层级：

```text
当前小说/
  作品设定/
    前文总结.md
    大纲图.md
    情节图谱.md
    continuity_timeline.json
    continuity_locations.json
    scene_state.json
  章节正文/
    chapter_1.md
  角色档案/
    README.md
    角色索引.json
    苏眠.json
    陆昭.json
```

全局素材库独立于具体小说：

```text
全局素材库/
  对话/
  情绪用词/
  描写方法/
  人物反应/
  场景描写/
  句式节奏/
  冲突桥段/
```

## 4. 角色灵魂模块 Schema

每个人物一个 JSON 文件，文件名默认使用角色名。

```json
{
  "schema_version": 1,
  "id": "char_su_mian",
  "name": "苏眠",
  "aliases": [],
  "basic": {
    "age": "",
    "gender": "",
    "identity": "",
    "appearance": "",
    "first_appearance": ""
  },
  "soul": {
    "core_desire": "",
    "core_fear": "",
    "personality": "",
    "bottom_line": "",
    "speech_pattern": "",
    "behavior_pattern": "",
    "emotional_response": "",
    "taboos": []
  },
  "state": {
    "current_location": "",
    "current_time": "",
    "physical_state": "",
    "emotional_state": "",
    "known_information": [],
    "unknown_information": [],
    "items_carried": []
  },
  "relationships": {},
  "memories": {
    "long_term": [],
    "recent": [],
    "chapter_events": []
  },
  "continuity": {
    "last_seen_chapter": 0,
    "last_seen_scene": "",
    "last_position": "",
    "open_threads": []
  },
  "material_preferences": {
    "dialogue_patterns": [],
    "emotion_words": [],
    "description_methods": []
  },
  "audit": {
    "created_at": "",
    "updated_at": "",
    "last_updated_by": ""
  }
}
```

字段分层原则：

- `basic`：年龄、身份、外貌等长期稳定事实。
- `soul`：人物底层驱动力和表达方式，不应被单章轻易改写。
- `state`：当前章节附近的临时状态。
- `relationships`：人物关系网。
- `memories.recent`：近期事件，允许频繁更新。
- `memories.long_term`：长期记忆，必须经过总控或用户确认。
- `continuity`：用于时间、地点、站位、携带物检查。
- `material_preferences`：从全局素材库引用的写作技法，不是小说事实。

## 5. 角色索引

`角色索引.json` 用于人物列表快速加载，避免每次打开页面都全量解析所有角色文件。

```json
{
  "schema_version": 1,
  "characters": [
    {
      "id": "char_su_mian",
      "name": "苏眠",
      "identity": "",
      "tags": ["主角", "高中线"],
      "file": "苏眠.json",
      "last_seen_chapter": 12,
      "current_location": "高二三班教室",
      "updated_at": ""
    }
  ]
}
```

索引只保存列表展示需要的轻量字段，详细信息仍以单个角色 JSON 为准。

## 6. 前端界面

新增“人物”视图，替代当前过于泛化的角色模型入口。

核心区域：

- 左侧：人物列表，支持搜索、标签筛选、主角/配角/反派分组。
- 中间：角色详情表单，按“基础设定、角色灵魂、当前状态、关系、记忆、连续性”分 Tab。
- 右侧：关系/出场/位置摘要，可后续接图谱视图。
- 底部：AI 审阅输入栏，选中字段后让总控提出修改建议。

人物列表卡片展示：

- 名字
- 身份
- 最近出场章节
- 当前地点
- 当前情绪/身体状态
- 是否存在待确认更新

## 7. 章节后自动更新流程

章节生成完成后，不允许 Writer 直接改角色档案。

新增 `CharacterMemoryUpdater`：

```text
章节成稿
  -> 提取本章出现人物
  -> 识别外貌/关系/情绪/位置/记忆/物品变化
  -> 生成角色更新草案
  -> Director 检查是否覆盖固定设定
  -> 总控/用户确认
  -> 写入对应角色 JSON 和角色索引
```

更新草案格式：

```json
{
  "chapter": 12,
  "updates": [
    {
      "character": "苏眠",
      "file": "苏眠.json",
      "changes": [
        {
          "path": "state.current_location",
          "before": "走廊",
          "after": "高二三班教室",
          "reason": "本章结尾角色进入教室",
          "confidence": 0.92,
          "requires_review": false
        }
      ]
    }
  ]
}
```

## 8. 事实优先级

角色模块必须遵守事实优先级：

```text
用户当前指令
> 已写章节正文
> 角色档案
> 时间地点连续性文件
> 作品设定/大纲/伏笔
> 全局素材库
> Agent 临时推测
```

全局素材库只能提供写法、技法和表达方式，不能覆盖角色事实。

## 9. Agent 使用规则

总控：

- 可读取当前小说全部角色档案。
- 可读取全局素材库和作者长期偏好。
- 负责审批角色档案更新草案。

Explorer：

- 只读取当前情节需要的人物摘要。
- 不读取角色未知信息。
- 不能修改角色档案。

Writer：

- 读取当前场景角色的 `basic`、`soul`、`state`、`relationships`。
- 写作时必须遵守 `speech_pattern`、`behavior_pattern` 和 `known_information`。
- 不允许把 `unknown_information` 写成角色已知。

Director：

- 检查人物 OOC、记忆越权、关系跳变、位置错乱。
- 审核角色更新草案。

Polisher：

- 只处理语言风格，不得改人物事实。

Inspiration：

- 独立处理上传素材。
- 可把素材拆成对话技法、情绪用词、描写方法、人物反应模板。
- 不能直接写入具体小说角色档案，必须交给总控筛选。

## 10. 项目未完善功能归并清单

人物列表优化项目不是孤立功能。为了让人物档案真正服务写作，需要把当前项目中尚未完善的功能按依赖关系并入同一张路线图。

### 10.1 总控当前小说上下文

现状：

- 前端自由对话已发送 `novel_path`。
- 后端已有 `build_chat_context_prompt()`。
- 但 `/chat/stream` 请求模型没有完整接入当前小说上下文。

优化目标：

- 总控自由对话必须读取当前选中小说的 `作品设定`、`角色档案`、`章节正文` 摘要。
- 总控可以读取全局素材库和作者长期偏好。
- 非总控 Agent 只能通过受限上下文读取当前小说相关内容。

和人物列表的关系：

- 总控在修改人物设定、解释人物状态、审阅章节时，必须基于当前小说的人物列表和角色灵魂模块。

### 10.2 连续性管理器

现状：

- 项目已有时间线摘要和角色档案，但缺少专门管理时间、地点、站位、物品位置的连续性文件。
- Director 的冲突检查仍偏 MVP，不能稳定发现时间和空间错误。

优化目标：

```text
作品设定/
  continuity_timeline.json
  continuity_locations.json
  scene_state.json
  continuity_rules.json
```

连续性管理器负责：

- 记录章节时间、场景时间、事件顺序。
- 记录地点结构、教室座位、人物站位、关键物品位置。
- 记录角色最后出现章节、当前位置、携带物。
- 写前为 Explorer/Writer 提供场景状态卡。
- 写后为 Director 提供冲突检查依据。

和人物列表的关系：

- `角色档案/*.json` 中的 `state` 和 `continuity` 字段必须和连续性文件同步。
- 章节后角色更新草案要同时更新角色状态和场景状态。

### 10.3 灵感 Agent 独立化

现状：

- Inspiration Agent 已接入章节工作流，但还只是流程节点。
- 上传文件、图片分析、拆文、素材整理没有成为独立工作台。

优化目标：

- Inspiration Agent 独立为“素材处理中心”。
- 用户上传文件、图片、片段后，由它拆解为结构化素材。
- 它只把分析结果交给总控登记，不直接污染具体小说事实。

素材输出示例：

```text
全局素材库/
  对话/
  情绪用词/
  描写方法/
  人物反应/
  场景描写/
  句式节奏/
  冲突桥段/
```

和人物列表的关系：

- 角色可以绑定适合自己的对话技法、情绪词库、动作反应模板。
- Writer 读取的是“技法引用”，不是照搬原素材。

### 10.4 全局素材库

现状：

- 当前系统有工具模式和灵感处理，但没有跨小说复用的全局素材资产库。

优化目标：

- 建立所有小说共用的素材库。
- 素材按对话、情绪、描写、人物反应、场景、节奏、冲突等类型拆分。
- 每条素材包含来源、拆解、可复用模式、适用场景、风险提示。

和人物列表的关系：

- 人物详情页可选择绑定素材标签。
- 总控给 Writer 组装上下文时，可把角色相关素材技法加入写作提示。

### 10.5 大纲图与情节图谱可视化

现状：

- 当前 `大纲图.md`、`情节图谱.md` 已能以节点形式展示。
- 但还不是 draw.io 式可拖拽、可连线、可导入导出的图编辑器。
- AI 修改节点目前只是把请求塞入总控输入框，没有自动生成 diff 并回写。

优化目标：

```text
作品设定/
  大纲图.md
  大纲图.graph.json
  大纲图.drawio
  情节图谱.md
  情节图谱.graph.json
  情节图谱.drawio
```

- `.graph.json` 作为主图数据源。
- `.md` 作为给 Agent 读取的文字镜像。
- `.drawio` 作为外部编辑兼容格式。
- 节点支持人物、地点、事件、伏笔、情绪、冲突等类型。

和人物列表的关系：

- 人物节点可以直接关联 `角色档案/*.json`。
- 角色详情页可以显示该人物参与的大纲节点和情节节点。

### 10.6 MCP 插件管理

现状：

- 设置页已有 MCP 插件管理卡片，但仍显示“待接入/未连接”。

优化目标：

- MCP 管理需要支持扫描、启用、停用、配置、状态检查。
- 第一批 MCP 建议包含：模型服务、文件检索、图谱渲染、长期记忆。

和人物列表的关系：

- 文件检索 MCP 必须限制在当前小说目录内，为角色档案检索提供边界。
- 长期记忆 MCP 只允许总控读取作者偏好，不能让普通 Agent 越权。

### 10.7 Agent Skill 后端生效

现状：

- 设置页能扫描 Skill，也能在本地 UI 绑定到 Agent。
- 绑定关系主要保存在 localStorage，尚未真正进入后端 Agent 执行链路。

优化目标：

- Skill 绑定需要传给后端。
- Agent 执行前加载对应 Skill。
- Skill 使用记录要能追踪到具体 Agent 和章节任务。

和人物列表的关系：

- Writer 可绑定文风类 Skill。
- Inspiration 可绑定拆文/素材整理 Skill。
- Director 可绑定连续性校验 Skill。

### 10.8 Polisher Diff UI

现状：

- Polisher 已输出 `annotations`。
- 前端目前主要在聊天消息里显示批注卡片。
- 还没有编辑器内高亮、逐条采纳、忽略、全部采纳的完整 Diff 体验。

优化目标：

- 成稿编辑器中高亮 AI 味或人物事实问题。
- 支持逐条采纳/忽略/全部采纳。
- 对涉及人物事实的改动，需要同步生成角色更新草案，而不是直接改角色档案。

和人物列表的关系：

- Polisher 不得改人物事实，只能提示“疑似人物设定冲突”。
- 人物事实修改必须走角色更新草案审批。

### 10.9 Director 真实校验

现状：

- 情节评估中的幻觉检测仍以字符串启发式为主。
- 终审逻辑仍有 MVP 模拟行为。

优化目标：

- Director 读取角色档案、连续性文件、已写章节摘要后做真实检查。
- 检查项包括 OOC、时间错乱、地点错乱、人物未知信息泄露、关系跳变、物品位置错误。

和人物列表的关系：

- Director 必须能定位冲突对应的角色文件和字段路径。
- 审核结果要能转成角色更新草案或章节修改意见。

### 10.10 测试与工程状态

现状：

- 部分测试仍按旧契约编写，例如 Polisher 返回字符串、工作流没有 Inspiration 节点。
- 新增功能后需要重新建立测试边界。

优化目标：

- 补齐角色文件 schema 测试。
- 补齐人物列表接口测试。
- 补齐章节后角色更新草案测试。
- 补齐 Inspiration 独立素材处理测试。
- 补齐 Director 连续性校验测试。

## 11. 后端接口

新增或改造接口：

```text
GET  /api/characters?novelPath=...
GET  /api/characters/:id?novelPath=...
POST /api/characters?novelPath=...
PUT  /api/characters/:id?novelPath=...
POST /api/characters/reindex?novelPath=...
POST /api/characters/extract-updates
POST /api/characters/apply-updates
GET  /api/continuity?novelPath=...
POST /api/continuity/update
POST /api/inspiration/materials/import
GET  /api/materials
POST /api/materials
POST /api/materials/bind-character
GET  /api/story-graph?kind=outline|plot&novelPath=...
POST /api/story-graph
POST /api/story-graph/export-drawio
POST /api/story-graph/import-drawio
GET  /api/mcp
POST /api/mcp/toggle
POST /api/agent-skills/bind
```

保留 `/api/memory?file=character_models.json` 兼容旧 QMD 入口，但人物列表以后优先使用新接口。

## 12. 实施阶段

### P0：角色文件标准化

- 为新建小说生成 `角色索引.json`。
- 给每个角色 JSON 使用统一 schema。
- 增加角色文件读写工具，兼容旧 `character_models.json` 聚合格式。

验收：

- 能列出 `角色档案/*.json`。
- 能新增、编辑、删除单个人物。
- 能重建 `角色索引.json`。

### P1：人物列表 UI

- 增加“人物”视图。
- 支持搜索、标签筛选、详情编辑。
- 角色状态变更后自动刷新索引。

验收：

- 用户能像管理资料卡一样管理人物。
- 每个人物单独保存为 JSON。

### P2：章节后记忆更新

- 增加 `CharacterMemoryUpdater`。
- 从成稿中提取角色变化。
- 生成待确认更新草案。
- 用户确认后写入角色文件。

验收：

- 生成章节后能看到“角色档案更新建议”。
- 可逐条采纳/拒绝。

### P3：连续性校验

- 和 `scene_state.json`、`continuity_timeline.json`、`continuity_locations.json` 联动。
- Director 检查位置、时间、人物已知信息。

验收：

- 能发现“角色上一场在走廊，本章突然坐在教室窗边但没有移动过程”这类问题。

### P4：素材库联动

- 角色可绑定全局素材库中的对话技法、情绪用词、描写方法。
- Writer 只引用技法，不复制原文。

验收：

- 写某个角色时能自动带入适合他的说话节奏和情绪反应模板。

### P5：总控上下文接入

- `/chat/stream` 支持 `novel_path`。
- 自由对话注入当前小说摘要、角色索引、关键角色档案。
- 总控可读取全局素材库和长期偏好。

验收：

- 总控回答角色、章节、时间地点问题时，默认基于当前选中小说。

### P6：灵感 Agent 独立素材中心

- 增加素材导入入口。
- 支持文本、图片分析结果、拆文结果入库。
- 生成素材卡片和分类标签。

验收：

- 上传/导入素材后，可在全局素材库中检索并绑定给角色。

### P7：draw.io 式图谱编辑

- `大纲图.md`、`情节图谱.md` 升级为 `.graph.json` 主数据 + `.md` 镜像。
- 支持节点拖拽、连线、编辑、AI 修改节点。
- 支持导入/导出 `.drawio`。

验收：

- 图谱节点可关联人物，人物详情页能看到参与节点。

### P8：MCP 与 Skill 接入

- MCP 插件管理从静态卡片变成真实接口。
- Agent Skill 绑定传入后端执行链路。

验收：

- Writer/Director/Inspiration 能按绑定 Skill 改变执行提示。
- MCP 状态可查看、启停可用。

### P9：Polisher Diff 与 Director 真实校验

- Polisher 批注进入编辑器高亮和逐条采纳流程。
- Director 基于角色档案和连续性文件做真实校验。

验收：

- 能发现并定位人物事实冲突。
- 能把“需要改角色档案”的结果转成待确认更新草案。

### P10：测试同步

- 更新旧测试契约。
- 增加人物、素材、图谱、连续性、Skill/MCP 的接口和流程测试。

验收：

- 基础单元测试不再因为 Inspiration/Polisher 新契约失败。

## 13. 验收标准

项目完成后应满足：

- 每个角色都是独立 JSON 文件。
- 人物列表能快速展示当前小说全部角色。
- 角色详情能编辑外貌、年龄、性格、关系、记忆、当前状态。
- 章节生成后能生成角色更新草案。
- 更新草案必须经过确认后才写入角色档案。
- Writer/Explorer 能按需读取相关人物，不再全量粗暴投喂。
- Director 能检查人物事实冲突和 OOC 风险。
- 全局素材库能辅助人物塑造，但不能污染小说事实。
- 总控自由对话默认基于当前选中小说上下文。
- Inspiration 独立处理上传素材，并把结构化结果交给总控。
- 大纲图和情节图谱可以用图编辑器直接修改，并同步为 Agent 可读文本。
- MCP 和 Skill 绑定不只是 UI 展示，而能进入实际执行链路。
- Polisher Diff 支持编辑器内逐条处理。

## 14. 暂缓范围

以下内容已纳入路线图，但不进入 P0-P2 的首轮交付：

- 自动从整本旧小说完美抽取全部角色。
- 完整的跨作品知识图谱。
- 自动生成高保真 draw.io 布局美化。
- 多用户协作和权限系统。

这些可以等人物列表、角色 schema、章节后更新草案跑通后再拆分。
