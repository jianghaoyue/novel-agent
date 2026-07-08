# Novel-Agent 工作流指南

## Task Management System (Harness)
本项目采用 Anthropic 推荐的长时运行 Agent 方法论，使用结构化 Harness 系统管理开发进度。在每次执行复杂代码修改时，必须遵循以下流程。

### 核心规则：
1. **启动必做**：在每个新会话/新任务开始时，在终端运行 `bash init.sh`（如果是 Windows，在 Git Bash 或 WSL 中运行）以快速恢复上下文，并查看当前剩余任务。
2. **读取状态**：阅读 `progress.txt` 了解之前的工作；阅读 `feature_list.json` 找到优先级最高的 `passes: false` 功能。
3. **单个推进**：每个会话只挑选 1~2 个功能点进行开发，避免贪多。
4. **验证后标记**：实现功能并经过真实验证（运行/测试代码不报错）后，才能在 `feature_list.json` 中将 `passes` 字段从 `false` 改为 `true`。**绝对禁止**修改 feature 描述、改变 JSON 结构或删除其他内容。
5. **及时提交**：每个功能完成后必须立刻执行 `git commit`。
6. **进度留痕**：在本次修改/会话结束前，必须在 `progress.txt` 的末尾追加本次会话的详细工作记录（完成了什么功能，修改了哪些文件）。

### 架构原则 (Forbidden Knowledge)
在实现代码时，请时刻牢记多 Agent 小说系统的核心护城河：**通过信息不对称创造惊喜**。
- 不要向写作、情节 Agent 投喂全本大纲。
- Agent 必须保持功能专一，不得发生越权行为。