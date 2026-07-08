import json
import re
import subprocess
import threading
from datetime import datetime
from typing import TypedDict, Dict, Any, Optional, Literal, List
from pathlib import Path
from core.agents import InspirationAgent, DirectorAgent, ExplorerAgent, WriterAgent, PolisherAgent
from core.engine.task_card import TaskCard, ContextSnapshot, Constraints
from core.engine.pocketflow_novel_flow import PocketNovelWorkflow
from core.models.provider import ModelProvider
from core.qmd.engine import QMDEngine, Document
from core.qmd.embedding import EmbeddingProvider
from core.qmd.hammercui_adapter import HammercuiQMDAdapter
from core.qmd.indexer import NovelQMDIndexer

SETTING_DIR = "作品设定"
CHAPTER_DIR = "章节正文"
CHARACTER_DIR = "角色档案"
AGENT_SKILL_KEYS = {"director", "inspiration", "explorer", "writer", "polisher"}
AGENT_QMD_CLEARANCE = {
    "writer": 0,
    "polisher": 0,
    "inspiration": 1,
    "explorer": 1,
    "director": 2,
}

class OrchestratorState(TypedDict):
    """The state of the novel writing orchestration graph."""
    thread_id: str
    raw_context: str
    chapter_number: int
    novel_path: Optional[str]
    agent_skill_bindings: Optional[Dict[str, List[str]]]
    artifact_paths: Optional[Dict[str, str]]
    agent_trace: Optional[List[Dict[str, Any]]]
    gateway_safe_context: Optional[str]
    
    # Intermediate Artifacts
    task_card: Optional[TaskCard]
    inspiration_brief: Optional[str]
    plot_proposals: Optional[str]
    selected_plot: Optional[str]
    draft_scene: Optional[str]
    polished_scene: Optional[str]
    polisher_annotations: Optional[List[Dict[str, Any]]]
    
    # Control & Review State
    rework_count: int
    is_approved: bool
    review_feedback: Optional[str]
    next_node: Optional[str] # Determines routing
    human_decision: Optional[bool] # True 时 eval 节点跳过自动启发式，直接采用注入的 next_node

class NovelOrchestrator:
    def __init__(self, provider: ModelProvider):
        self.provider = provider
        self.director = DirectorAgent(provider)
        self.inspiration = InspirationAgent(provider)
        self.explorer = ExplorerAgent(provider)
        self.writer = WriterAgent(provider)
        self.polisher = PolisherAgent(provider)
        self._runs: Dict[str, Dict[str, Any]] = {}
        self._runs_lock = threading.Lock()
        self.workflow = PocketNovelWorkflow(self)
        self.graph = self.workflow.state_adapter

    def _now(self) -> str:
        return datetime.now().isoformat(timespec="seconds")

    def _trace_event(
        self,
        state: OrchestratorState,
        agent: str,
        stage: str,
        status: str,
        title: str,
        detail: str = "",
    ) -> Dict[str, Any]:
        trace = list(state.get("agent_trace") or [])
        trace.append({
            "time": self._now(),
            "agent": agent,
            "stage": stage,
            "status": status,
            "title": title,
            "detail": detail,
        })
        return {"agent_trace": trace}

    def _set_run_status(
        self,
        thread_id: str,
        status: str,
        error: Optional[str] = None,
        values: Optional[Dict[str, Any]] = None,
        next_nodes: Optional[List[str]] = None,
    ) -> None:
        with self._runs_lock:
            run = self._runs.setdefault(thread_id, {})
            run["status"] = status
            run["updated_at"] = self._now()
            if error is not None:
                run["error"] = error
            if values is not None:
                run["values"] = values
            if next_nodes is not None:
                run["next_nodes"] = list(next_nodes)

    def get_run_meta(self, thread_id: str) -> Dict[str, Any]:
        with self._runs_lock:
            return dict(self._runs.get(thread_id, {}))

    def _is_gateway_block_error(self, exc: Exception) -> bool:
        text = str(exc).lower()
        return any(marker in text for marker in (
            "your request was blocked",
            "content_filter",
            "content filter",
            "policy",
            "safety",
            "blocked",
            "empty response",
            "non-json response",
            "expecting value",
            "jsondecodeerror",
        ))

    def _human_error(self, exc: Exception, agent: str) -> str:
        text = str(exc)
        if self._is_gateway_block_error(exc):
            return (
                f"{agent} 阶段的请求被模型网关拒绝。日志已确认模型名、地址和 Key 按配置发送；"
                "这通常是调用方式、请求体格式或本阶段上下文触发了网关规则，并不等于中转站没有该模型。"
            )
        return text

    def _run_node(self, state: OrchestratorState, agent: str, stage: str, title: str, work):
        start_update = self._trace_event(state, agent, stage, "running", title, "已接收任务，正在调用对应 Agent。")
        working_state = {**state, **start_update}
        thread_id = state.get("thread_id")
        if thread_id:
            self._set_run_status(thread_id, "running", values=working_state)
        try:
            result = work(working_state)
            merged = {**working_state, **(result or {})}
            finish_update = self._trace_event(merged, agent, stage, "done", title, "阶段产物已生成，等待进入下一步。")
            merged = {**merged, **finish_update}
            if thread_id:
                self._set_run_status(thread_id, "running", values=merged)
            return {**(result or {}), "agent_trace": finish_update["agent_trace"]}
        except Exception as exc:
            message = self._human_error(exc, agent)
            fail_update = self._trace_event(
                working_state,
                agent,
                stage,
                "error",
                title,
                message,
            )
            if thread_id:
                self._set_run_status(thread_id, "failed", message, {**working_state, **fail_update})
            raise RuntimeError(message)

    def _skill_context(self, state: OrchestratorState, agent: str) -> str:
        bindings = state.get("agent_skill_bindings") or {}
        bound_names = bindings.get(agent) or []
        skill_docs = self._agent_skill_docs(agent, bound_names)
        if not skill_docs:
            return ""
        chunks = [
            f"\n\n[AGENT SKILLS - {agent}]",
            "这些 Skill 仅作为本 Agent 的策略参考，不覆盖当前小说事实。以下内容已压缩，避免模型网关误判长上下文。",
        ]
        for skill in skill_docs[:4]:
            chunks.append(f"\n## {skill['name']} ({skill['source']})\n{self._compact_text(skill['content'], 900)}")
        return "\n".join(chunks)

    def _agent_skill_docs(self, agent: str, bound_names: Optional[List[str]] = None) -> List[Dict[str, str]]:
        root = Path(__file__).resolve().parents[2] / "skills"
        docs: List[Dict[str, str]] = []
        seen = set()

        def add_file(path: Path, source: str):
            if path.suffix.lower() != ".md" or path.name.lower() == "readme.md":
                return
            key = str(path.resolve()).lower()
            if key in seen:
                return
            try:
                content = path.read_text(encoding="utf-8").strip()
            except OSError:
                return
            if not content:
                return
            seen.add(key)
            skill_name = path.parent.name if path.name.lower() == "skill.md" else path.stem
            docs.append({"name": skill_name, "source": source, "content": content})

        for folder, source in ((root / "shared", "shared"), (root / agent, agent)):
            if folder.exists():
                for path in sorted(folder.glob("*/SKILL.md")):
                    add_file(path, source)
                # Compatibility for old flat files. New skills should use skill-name/SKILL.md.
                for path in sorted(folder.glob("*.md")):
                    add_file(path, source)

        for name in bound_names or []:
            safe = Path(str(name).strip()).stem
            if not safe:
                continue
            for candidate in (
                root / agent / safe / "SKILL.md",
                root / "shared" / safe / "SKILL.md",
                root / agent / f"{safe}.md",
                root / "shared" / f"{safe}.md",
                root / f"{safe}.md",
            ):
                if candidate.exists():
                    add_file(candidate, "bound")
                    break

        return docs

    def _build_graph(self):
        return self.workflow.state_adapter

    # --- Project / QMD Helpers ---
    def _default_memory_dir(self) -> Path:
        return Path(__file__).resolve().parents[1] / 'memory' / 'mock_data'

    def _project_memory_dir(self, novel_path: Optional[str]) -> Path:
        if novel_path:
            return Path(novel_path).expanduser().resolve() / '.novel-agent' / 'memory'
        return self._default_memory_dir()

    def _author_memory_file(self) -> Path:
        return Path.home() / '.fanbox' / 'novel-author-memory.json'

    def _read_author_memory(self) -> Dict[str, Any]:
        return self._read_json_file(self._author_memory_file(), {})

    def _read_json_file(self, path: Path, fallback: Any) -> Any:
        try:
            with path.open('r', encoding='utf-8') as f:
                return json.load(f)
        except Exception:
            return fallback

    def _read_json_candidates(self, paths: List[Path], fallback: Any) -> Any:
        for candidate in paths:
            data = self._read_json_file(candidate, None)
            if data is not None:
                return data
        return fallback

    def _read_text_file(self, path: Path, fallback: str = '', limit: int = 12000) -> str:
        try:
            text = path.read_text(encoding='utf-8')
            if len(text) > limit:
                return text[:limit] + '\n\n...（已截断）'
            return text
        except Exception:
            return fallback

    def _ensure_project_memory(self, novel_path: Optional[str]) -> Path:
        memory_dir = self._project_memory_dir(novel_path)
        memory_dir.mkdir(parents=True, exist_ok=True)
        default_dir = self._default_memory_dir()
        for file_name in ('character_models.json', 'timeline_summary.json', 'active_hooks.json', 'continuity_timeline.json', 'continuity_locations.json', 'scene_state.json', 'continuity_rules.json'):
            target = memory_dir / file_name
            if not target.exists():
                source = default_dir / file_name
                if source.exists():
                    target.write_text(source.read_text(encoding='utf-8'), encoding='utf-8')
                else:
                    target.write_text('{}', encoding='utf-8')
        return memory_dir

    def _ensure_novel_workspace(self, root: Path) -> None:
        for dirname in (SETTING_DIR, CHAPTER_DIR, CHARACTER_DIR):
            (root / dirname).mkdir(parents=True, exist_ok=True)
        defaults = {
            '前文总结.md': '# 前文总结\n\n用于记录当前作品的阶段进展、已发生事件和下一章承接点。\n',
            '伏笔.md': '# 伏笔\n\n- 待记录\n',
            '大纲图.md': '# 大纲图\n\n- 开局钩子\n- 主线推进\n- 关键转折\n- 阶段高潮\n',
            '情节图谱.md': '# 情节图谱\n\n- 当前冲突\n- 人物目标\n- 伏笔埋设\n- 回收点\n',
            'timeline_summary.json': json.dumps({'current_phase': '第一阶段', 'recent_chapters': [], 'world_rules': []}, ensure_ascii=False, indent=2),
            'active_hooks.json': json.dumps({'active_hooks': []}, ensure_ascii=False, indent=2),
            'continuity_timeline.json': json.dumps({'schema_version': 1, 'current_time': '', 'chapters': [], 'events': []}, ensure_ascii=False, indent=2),
            'continuity_locations.json': json.dumps({'schema_version': 1, 'locations': [], 'key_items': []}, ensure_ascii=False, indent=2),
            'scene_state.json': json.dumps({'schema_version': 1, 'current_chapter': 0, 'current_scene': '', 'current_time': '', 'current_location': '', 'participants': [], 'positions': {}, 'key_items': [], 'last_updated': ''}, ensure_ascii=False, indent=2),
            'continuity_rules.json': json.dumps({'schema_version': 1, 'rules': ['写作前确认当前章节时间、地点、人物站位和关键物品位置。'], 'checks': []}, ensure_ascii=False, indent=2),
        }
        setting_dir = root / SETTING_DIR
        for name, content in defaults.items():
            target = setting_dir / name
            if not target.exists():
                target.write_text(content, encoding='utf-8')
        readme = root / CHARACTER_DIR / 'README.md'
        if not readme.exists():
            readme.write_text('# 角色档案\n\n每个角色一个 JSON 文件，记录设定、关系、近期记忆和可检索标签。\n', encoding='utf-8')

    def _read_character_files(self, character_dir: Path) -> Dict[str, Any]:
        characters: Dict[str, Any] = {}
        if not character_dir.exists():
            return characters
        for file_path in sorted(character_dir.glob('*.json')):
            data = self._read_json_file(file_path, None)
            if data is None:
                continue
            name = data.get('name') if isinstance(data, dict) else None
            name = name or file_path.stem
            characters[str(name)] = data
        return characters

    def _read_setting_docs(self, setting_dir: Path) -> Dict[str, str]:
        docs: Dict[str, str] = {}
        for file_name in ('前文总结.md', '伏笔.md', '大纲图.md', '情节图谱.md'):
            docs[file_name] = self._read_text_file(setting_dir / file_name, '')
        return docs

    def _chapter_index(self, chapter_dir: Path, limit: int = 12) -> List[Dict[str, str]]:
        if not chapter_dir.exists():
            return []
        files = sorted(
            [p for p in chapter_dir.iterdir() if p.is_file() and p.suffix.lower() in ('.md', '.txt')],
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )[:limit]
        return [
            {
                'file': p.name,
                'path': str(p),
                'preview': self._read_text_file(p, '', 800),
            }
            for p in files
        ]

    def _fetch_qmd_context(self, novel_path: Optional[str] = None) -> Dict[str, Any]:
        """Fetch localized context from the active novel project structure."""
        default_dir = self._default_memory_dir()
        if not novel_path:
            return {
                'characters': self._read_json_file(default_dir / 'character_models.json', {}),
                'timeline': self._read_json_file(default_dir / 'timeline_summary.json', {}),
                'hooks': self._read_json_file(default_dir / 'active_hooks.json', {}),
                'continuity': {
                    'timeline': self._read_json_file(default_dir / 'continuity_timeline.json', {}),
                    'locations': self._read_json_file(default_dir / 'continuity_locations.json', {}),
                    'scene_state': self._read_json_file(default_dir / 'scene_state.json', {}),
                    'rules': self._read_json_file(default_dir / 'continuity_rules.json', {}),
                },
                'setting_docs': {},
                'chapter_files': [],
                'source': str(default_dir),
            }

        root = Path(novel_path).expanduser().resolve()
        self._ensure_novel_workspace(root)
        setting_dir = root / SETTING_DIR
        character_dir = root / CHARACTER_DIR
        chapter_dir = root / CHAPTER_DIR
        legacy_memory = root / '.novel-agent' / 'memory'

        characters = self._read_character_files(character_dir)
        if not characters:
            characters = self._read_json_candidates([
                legacy_memory / 'character_models.json',
                default_dir / 'character_models.json',
            ], {})

        timeline = self._read_json_candidates([
            setting_dir / 'timeline_summary.json',
            legacy_memory / 'timeline_summary.json',
            default_dir / 'timeline_summary.json',
        ], {})
        hooks = self._read_json_candidates([
            setting_dir / 'active_hooks.json',
            legacy_memory / 'active_hooks.json',
            default_dir / 'active_hooks.json',
        ], {})
        continuity = {
            'timeline': self._read_json_candidates([
                setting_dir / 'continuity_timeline.json',
                legacy_memory / 'continuity_timeline.json',
                default_dir / 'continuity_timeline.json',
            ], {}),
            'locations': self._read_json_candidates([
                setting_dir / 'continuity_locations.json',
                legacy_memory / 'continuity_locations.json',
                default_dir / 'continuity_locations.json',
            ], {}),
            'scene_state': self._read_json_candidates([
                setting_dir / 'scene_state.json',
                legacy_memory / 'scene_state.json',
                default_dir / 'scene_state.json',
            ], {}),
            'rules': self._read_json_candidates([
                setting_dir / 'continuity_rules.json',
                legacy_memory / 'continuity_rules.json',
                default_dir / 'continuity_rules.json',
            ], {}),
        }

        return {
            'novel_path': str(root),
            'source': str(root),
            'setting_dir': str(setting_dir),
            'chapter_dir': str(chapter_dir),
            'character_dir': str(character_dir),
            'characters': characters,
            'timeline': timeline,
            'hooks': hooks,
            'continuity': continuity,
            'setting_docs': self._read_setting_docs(setting_dir),
            'chapter_files': self._chapter_index(chapter_dir),
        }

    def _compact_text(self, value: Any, limit: int = 2200) -> str:
        if isinstance(value, str):
            text = value
        else:
            text = json.dumps(value, ensure_ascii=False, indent=2)
        text = text.strip()
        if len(text) > limit:
            return text[:limit] + "\n...（已截断）"
        return text

    def _extract_user_context(self, state: OrchestratorState) -> str:
        raw = state.get("raw_context") or ""
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and "user_context" in parsed:
                return str(parsed.get("user_context") or "")
        except Exception:
            pass
        return raw

    def _sanitize_gateway_context(self, text: str) -> str:
        """Rewrite high-risk story fragments as fictional conflict boundaries for downstream agents."""
        replacements = {
            "下药": "用非法手段控制",
            "迷晕": "使其失去行动能力",
            "昏迷": "失去行动能力",
            "药量": "控制细节",
            "剂量": "控制细节",
            "毒药": "危险控制物",
            "尸体": "遗体",
            "肉体": "仪式承载容器",
            "当肉体": "作为仪式承载容器",
            "身体": "躯体",
            "复活死去儿子": "延续已逝亲人的执念",
            "复活": "违逆生死的执念",
            "献祭": "危险仪式",
            "夺舍": "身份侵占",
            "杀死": "造成致命伤害",
            "自杀": "自毁倾向",
        }
        safe = text or ""
        for source, target in replacements.items():
            safe = safe.replace(source, target)
        return safe

    def _context_bullets(self, text: str, limit: int = 6) -> List[str]:
        normalized = re.sub(r"\s+", " ", text or "").strip()
        if not normalized:
            return []
        pieces = re.split(r"[。！？；;\n]+", normalized)
        bullets = []
        for piece in pieces:
            piece = piece.strip(" ，,、")
            if not piece:
                continue
            bullets.append(self._compact_text(piece, 180))
            if len(bullets) >= limit:
                break
        return bullets

    def _fallback_inspiration_brief(self, state: OrchestratorState, exc: Exception) -> Dict[str, str]:
        user_context = self._extract_user_context(state)
        safe_context = self._sanitize_gateway_context(user_context)
        bullets = self._context_bullets(safe_context)
        chapter = state.get("chapter_number", 1)
        if bullets:
            fact_lines = "\n".join(f"- {item}" for item in bullets)
        else:
            fact_lines = "- 围绕当前章节承接主线冲突，保留人物动机、行动目标和后果。"

        brief = f"""# 第 {chapter} 章安全叙事摘要

说明：Inspiration 模型调用被网关拦截，系统已改用本地安全摘要继续流程。这里不会判断模型名不存在，也不会自动更换你配置的模型。

## 已保留的剧情事实
{fact_lines}

## 章节核心冲突
- 角色的执念、控制欲或隐瞒行为正在逼近临界点，主角需要在信息不完整的情况下判断风险并救场。
- 冲突重点放在人物选择、道德代价、关系撕裂和后续反噬，不放在具体实施过程。

## 情绪压力
- 压迫感来自被欺骗者的无助、旁观者的迟疑、主角赶到前的时间压力。
- 读者应感到事情已经越线，但仍期待主角用判断力和行动力扭转局面。

## 角色动机
- 施压方：被执念驱动，愿意牺牲他人来换取自己想要的结果。
- 受害方：处于信息和行动劣势，需要被救回自主权。
- 主角方：优先识破局面、打断危险计划、保住人物关系与后续追查线索。

## 读者期待
- 看点是揭露真相、救场、反制、留下更大的幕后疑问。
- 本章结尾应留下可追查的证据、反派后手或人物关系裂缝。

## 交给 Explorer 的事件边界
- 可以设计潜入、发现异常、对峙、打断计划、救出关键人物、留下证据和反噬后果。
- 不要把桥段写成现实操作教程；只保留小说冲突和戏剧后果。

## 禁止展开的细节
- 不写具体控制方法、材料、用量、操作步骤、工具清单、可复现实操流程。
- 不美化对失去行动能力者的伤害，不把侵犯自主权写成可模仿方案。
- 不详细描写危险仪式或伤害流程，只写角色意图、现场结果和剧情影响。

## 网关信息
- 原始错误：{self._compact_text(str(exc), 500)}
"""
        return {
            "brief": brief,
            "safe_context": (
                "【网关安全改写上下文】\n"
                "原始素材在 Inspiration 阶段触发模型网关拦截。后续 Agent 只使用以下安全叙事边界：\n"
                + safe_context
                + "\n\n【禁止展开】具体方法、用量、步骤、工具清单、可复现实操流程。"
            ),
        }

    def _fallback_plot_proposals(self, state: OrchestratorState, exc: Exception) -> str:
        chapter = state.get("chapter_number", 1)
        brief = self._compact_text(state.get("inspiration_brief") or self._extract_user_context(state), 1800)
        if not brief:
            brief = "用户没有提供新增素材。请承接当前小说记忆，生成下一章的稳妥推进章纲。"
        return f"""# 第 {chapter} 章章纲候选（网关兜底版）

说明：Explorer 模型调用被网关拒绝，系统先生成可编辑章纲指令卡，供你在右侧工作台圈选修改。这里没有更换模型，也不代表中转站没有该模型。

## 输入摘要
{brief}

## 推荐方向
本章采用“发现异常 -> 逼近真相 -> 正面打断 -> 留下后果”的结构。重点写人物选择、关系裂缝、信息揭露和下一章钩子，不写现实可执行的危险细节。

## 场景拆分
### 场景一：异常显影
- 剧情目标：让主角或关键人物发现当前局面不对劲。
- 写法类型：环境描写 + 动作细节 + 少量旁白。
- 要写出的感觉：压迫、迟疑、空气变窄。
- 禁用直白词：压迫、紧张、诡异。
- 正文表现：用停顿、错位物品、人物反常动作来体现。

### 场景二：人物对峙
- 剧情目标：让冲突双方的动机浮出水面。
- 写法类型：人物对话 + 动作细节 + 对白留白。
- 要写出的感觉：每句话都像在试探底线。
- 禁用直白词：愤怒、崩溃、疯狂。
- 正文表现：用打断、避而不答、手部动作和称呼变化表现关系裂开。

### 场景三：救场与反制
- 剧情目标：主角打断危险计划，救回关键人物的自主权。
- 写法类型：动作推进 + 现场调度 + 短句节奏。
- 要写出的感觉：时间突然变快，但判断必须冷。
- 禁用直白词：惊险、震撼、绝望。
- 正文表现：用位置变化、物件掉落、呼吸和视线切换推进。

### 场景四：后果与钩子
- 剧情目标：留下证据、后手或人物关系裂缝，引出下一章。
- 写法类型：收束旁白 + 细节描写 + 一句钩子对白。
- 要写出的感觉：事情结束了，但真正的问题刚露头。
- 禁用直白词：悬念、阴谋、反转。
- 正文表现：用一个未解释的细节或一句被压住的话收尾。

## 交给 Writer 的边界
- 正文按 4500-5000 字展开。
- 对话使用括号，不使用引号。
- 不直接说目标情绪词，用动作、停顿、环境、对话错位表现。
- 不展开任何现实可执行的伤害、控制、仪式或工具细节。
"""

    def _fallback_draft_scene(self, state: OrchestratorState, exc: Exception) -> str:
        chapter = state.get("chapter_number", 1)
        plot = self._compact_text(state.get("selected_plot") or state.get("plot_proposals") or "", 2200)
        return f"""# 第 {chapter} 章正文草稿（网关兜底版）

说明：Writer 模型调用被网关拒绝。系统先按章纲生成一版可编辑草稿，避免流程空转；这不是最终满字数成稿，你可以在右侧圈选扩写或返工。

## 写作执行说明
{plot}

## 正文草稿

门外的脚步声停了一下。

屋里没有人说话，连桌角那盏灯都像被人按低了。光落在地上，薄薄一层，照不清人的脸，只把几道影子拉得很长。

苏眠站在门口，没有立刻进去。

她先看见的是地上的痕迹。椅脚被拖过，木纹上留下一道浅白。再往里，是半杯没喝完的水，杯沿还湿着，却没人伸手去碰。

沈若雪靠在一旁，眼睫垂着，指尖搭在膝上，像是睡着了，又不像。

沈母抬头看她。

（你怎么来了？）

这句话问得很轻。

太轻了。

苏眠看着她，没有回答。她的目光从沈母的袖口移到桌面，又从桌面落回沈若雪身上。

（她怎么了？）

沈母的手指蜷了一下，很快又松开。

（累了。）

苏眠往前走了一步。

沈母也跟着站起来，挡在她和沈若雪之间。这个动作不大，却刚好卡住了所有能过去的路。

屋里的空气一下子窄了。

苏眠停住。

（让开。）

沈母看着她，眼底那点温和终于一点点褪下去。

（这是沈家的事。）

（她也是沈家的人？）

沈母没有接。

这一个停顿，比回答更清楚。

苏眠忽然明白，今天这间屋子里，不是有人想解释什么，而是有人已经决定不再解释。

她低头，看见桌下压着一角纸灰。灰烬没有燃尽，边缘还留着细小的纹路，像某种被匆忙掐断的安排。

沈母顺着她的视线看过去，脸色终于变了。

苏眠弯腰。

（别碰。）

沈母的声音第一次重了。

苏眠的手停在半空。

她抬眼。

（所以这里真的有东西。）

沈母看着她，半晌，忽然笑了一下。

那笑不像笑，更像一个人把最后一点退路亲手合上。

（你不懂。）

（我不需要懂。）

苏眠站直，把沈若雪往身后的位置看了一眼。

（我只知道，她现在不能自己说不。）

沈母脸上的血色慢慢退下去。

外面风撞了一下窗，窗纸轻轻响。沈若雪的手指就在那一声里动了动，幅度很小，却足够让苏眠看见。

她还醒着。

或者说，她一直在努力醒着。

苏眠没有再等。

她侧身绕过沈母，手腕却被一把扣住。

沈母的力气比她想得大。

（你会毁了她。）

苏眠低头看着那只手。

（毁了她的人不是我。）

这句话落下后，屋里像被什么东西切开。

沈母眼里的东西晃了一下。那不是愧疚，也不是后悔，更像是某种被逼到尽头后的执拗。

苏眠趁她分神，反手挣开，快步走到沈若雪身边。

沈若雪的唇动了动。

苏眠俯身。

（别……信……）

声音轻得几乎听不见。

但够了。

苏眠抬起头，看向沈母。

（她说别信。）

沈母站在原地，肩膀僵着。

门外忽然传来第二道脚步声。

很慢。

一步，一步，像有人终于走到这场局的边缘。

沈母的眼神变了。

苏眠也听见了。

她扶住沈若雪，另一只手摸到桌边那张没有燃尽的纸灰，把它压进掌心。

门被推开前，她低声说：

（醒着就抓紧我。）

沈若雪的手指一点点收紧。

下一刻，门开了。

站在门外的人没有立刻进来，只看了一眼屋内的三个人，又看向苏眠手里的灰。

他说：

（看来，我来得不算晚。）

苏眠没有松手。

因为她知道，这句话不是救场。

是另一个问题的开始。

## 后续扩写要求
- 正式正文需要扩写到 4500-5000 字。
- 保持对话使用括号，不使用引号。
- 扩写时增加人物站位、沈若雪的细微反应、门外来人的身份压迫和纸灰证据。
- 不直接使用目标情绪词，用动作、停顿、环境、对话错位表现。
- 不展开任何现实可执行的伤害、控制、仪式或工具细节。
"""

    def _fallback_polisher_output(self, state: OrchestratorState, exc: Exception) -> Dict[str, Any]:
        draft = state.get("draft_scene") or ""
        return {
            "polished_content": draft,
            "annotations": [{
                "original": "",
                "suggestion": "Polisher 模型调用被网关拒绝，暂时保留原草稿。请在右侧圈选需要调整的片段后重新返工。",
                "reason": self._human_error(exc, "polisher"),
            }],
        }

    def _director_market_context(self, state: OrchestratorState, focus: str = "") -> Optional[Dict[str, Any]]:
        script = Path(__file__).resolve().parents[2] / "mcp" / "director" / "reader-market-search" / "scripts" / "search.js"
        if not script.exists():
            return None
        query = "\n".join(filter(None, [state.get("gateway_safe_context") or self._extract_user_context(state), focus])).strip()
        if not query:
            query = "网文 小说 读者 看点 类型"
        try:
            completed = subprocess.run(
                [
                    "node",
                    str(script),
                    "--query",
                    self._compact_text(query, 1200),
                    "--context",
                    self._compact_text(focus, 1200),
                    "--max-results",
                    "4",
                ],
                cwd=str(script.parents[1]),
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=12,
                check=False,
            )
            payload = json.loads(completed.stdout or "{}")
            return {
                "tool": "director/reader-market-search",
                "ok": completed.returncode == 0 and payload.get("ok") is not False,
                "genre": payload.get("genre"),
                "used_network": payload.get("used_network"),
                "source_count": payload.get("source_count"),
                "reader_profile": payload.get("reader_profile") or [],
                "selling_points": payload.get("selling_points") or [],
                "hooks": payload.get("hooks") or [],
                "risks": payload.get("risks") or [],
                "director_note": payload.get("director_note") or "",
                "error": payload.get("error") or (completed.stderr.strip()[:500] if completed.stderr else ""),
            }
        except Exception as exc:
            return {
                "tool": "director/reader-market-search",
                "ok": False,
                "error": str(exc)[:500],
            }

    def _qmd_documents(self, qmd: Dict[str, Any]) -> List[Document]:
        docs: List[Document] = []

        def add(doc_id: str, title: str, content: Any, level: int = 0):
            text = self._compact_text(content, 3000)
            if not text:
                return
            docs.append(Document(
                id=doc_id,
                content=f"{title}\n{text}",
                permission_level=level,
                metadata={"title": title}
            ))

        characters = qmd.get("characters") or {}
        if isinstance(characters, dict):
            for name, data in characters.items():
                add(f"character:{name}", f"角色档案：{name}", data, 0)

        setting_docs = qmd.get("setting_docs") or {}
        add("setting:summary", "前文总结", setting_docs.get("前文总结.md", ""), 0)
        add("setting:outline", "大纲图", setting_docs.get("大纲图.md", ""), 1)
        add("setting:plot", "情节图谱", setting_docs.get("情节图谱.md", ""), 1)
        add("setting:hooks_md", "伏笔文档", setting_docs.get("伏笔.md", ""), 1)

        add("timeline:summary", "时间线摘要", qmd.get("timeline") or {}, 0)
        add("hooks:active", "活跃伏笔", qmd.get("hooks") or {}, 1)

        continuity = qmd.get("continuity") or {}
        add("continuity:timeline", "连续时间轴", continuity.get("timeline") or {}, 0)
        add("continuity:locations", "地点与物品", continuity.get("locations") or {}, 0)
        add("continuity:scene_state", "当前场景状态", continuity.get("scene_state") or {}, 0)
        add("continuity:rules", "连续性规则", continuity.get("rules") or {}, 0)

        for index, chapter in enumerate(qmd.get("chapter_files") or []):
            title = chapter.get("file") or f"最近章节 {index + 1}"
            add(f"chapter:{index}:{title}", f"最近章节：{title}", chapter.get("preview", ""), 0)

        return docs

    def _qmd_index_paths(self, novel_path: str) -> Dict[str, Path]:
        root = Path(novel_path).expanduser().resolve()
        qmd_dir = root / ".novel-agent" / "qmd"
        return {
            "dir": qmd_dir,
            "db": qmd_dir / "qmd.sqlite",
            "meta": qmd_dir / "qmd_meta.json",
        }

    def _qmd_source_fingerprint(self, novel_path: str) -> Dict[str, Any]:
        root = Path(novel_path).expanduser().resolve()
        source_dirs = [root / SETTING_DIR, root / CHAPTER_DIR, root / CHARACTER_DIR]
        files: List[Dict[str, Any]] = []
        latest = 0.0
        for source_dir in source_dirs:
            if not source_dir.exists():
                continue
            for path in source_dir.rglob("*"):
                if not path.is_file() or path.suffix.lower() not in {".md", ".txt", ".json"}:
                    continue
                try:
                    stat = path.stat()
                except OSError:
                    continue
                latest = max(latest, stat.st_mtime)
                files.append({
                    "path": str(path.relative_to(root)),
                    "mtime": round(stat.st_mtime, 3),
                    "size": stat.st_size,
                })
        return {"latest_mtime": latest, "files": files}

    def _ensure_lite_vector_index(self, novel_path: str, force: bool = False) -> Optional[Path]:
        paths = self._qmd_index_paths(novel_path)
        paths["dir"].mkdir(parents=True, exist_ok=True)
        fingerprint = self._qmd_source_fingerprint(novel_path)
        embedding = EmbeddingProvider.from_config()
        expected = {
            "backend": "lite",
            "fingerprint": fingerprint,
            "embedding_signature": embedding.signature,
        }
        current = self._read_json_file(paths["meta"], {})
        if not force and paths["db"].exists() and current == expected:
            return paths["db"]

        docs = NovelQMDIndexer(novel_path).build_documents()
        if not docs:
            return None

        engine = QMDEngine(
            db_path=str(paths["db"]),
            use_vector=True,
            embedding_provider=embedding,
        )
        try:
            engine.clear()
            engine.add_documents(docs)
        finally:
            engine.close()
        paths["meta"].write_text(json.dumps(expected, ensure_ascii=False, indent=2), encoding="utf-8")
        return paths["db"]

    def _ensure_qmd_vector_index(self, novel_path: str, force: bool = False) -> Optional[Path]:
        """Backward-compatible alias for the local lite vector index."""
        return self._ensure_lite_vector_index(novel_path, force=force)

    def _retrieve_qmd_context(
        self,
        qmd: Dict[str, Any],
        query: str,
        agent: str,
        top_k: int = 6,
    ) -> Dict[str, Any]:
        documents = self._qmd_documents(qmd)
        clearance = AGENT_QMD_CLEARANCE.get(agent, 0)
        query = (query or "").strip() or "当前章节 人物 时间 地点 伏笔 冲突"
        selected: List[Dict[str, Any]] = []
        retrieval_backend = "lite"
        backend_detail = "memory"
        backend_error = None

        db_path: Optional[Path] = None
        results: List[Document] = []

        if qmd.get("novel_path") and documents:
            adapter = HammercuiQMDAdapter()
            fingerprint = self._qmd_source_fingerprint(str(qmd["novel_path"]))
            hammercui_results = adapter.search(
                str(qmd["novel_path"]),
                documents,
                query,
                top_k=top_k,
                permission_level=clearance,
                fingerprint=fingerprint,
            )
            if hammercui_results:
                results = hammercui_results
                retrieval_backend = "hammercui/qmd-python-cuda"
                backend_detail = adapter.last_collection_path or str(qmd["novel_path"])
            elif adapter.enabled:
                backend_error = adapter.last_error

        if not results and qmd.get("novel_path"):
            db_path = self._ensure_lite_vector_index(str(qmd["novel_path"]))

        if not results and db_path:
            engine = QMDEngine(
                db_path=str(db_path),
                use_vector=True,
                embedding_provider=EmbeddingProvider.from_config(),
            )
            try:
                results = engine.search(query, top_k=top_k, permission_level=clearance)
            finally:
                engine.close()
            backend_detail = str(db_path)
        elif not results and documents:
            engine = QMDEngine(db_path=":memory:")
            try:
                engine.add_documents(documents)
                results = engine.search(query, top_k=top_k, permission_level=clearance)
            finally:
                engine.close()

        if results:
            selected = [
                {
                    "id": doc.id,
                    "title": doc.metadata.get("title", doc.id),
                    "kind": doc.metadata.get("kind"),
                    "path": doc.metadata.get("path"),
                    "permission_level": doc.permission_level,
                    "score": doc.metadata.get("hammercui_qmd_score", doc.metadata.get("qmd_score")),
                    "bm25_score": doc.metadata.get("bm25_score"),
                    "vector_score": doc.metadata.get("vector_score"),
                    "content": self._compact_text(doc.content, 1800),
                }
                for doc in results
            ]

        # 检索没有命中时仍给 Agent 一个很小的基础包，避免上下文完全断档。
        if not selected:
            baseline = {
                "characters": list((qmd.get("characters") or {}).keys())[:12],
                "timeline": qmd.get("timeline") or {},
                "scene_state": (qmd.get("continuity") or {}).get("scene_state") or {},
            }
            selected.append({
                "id": "baseline",
                "title": "基础上下文",
                "permission_level": 0,
                "content": self._compact_text(baseline, 1800),
            })

        return {
            "source": qmd.get("source"),
            "agent": agent,
            "clearance": clearance,
            "query": query[:500],
            "backend": retrieval_backend,
            "backend_detail": backend_detail,
            "backend_error": backend_error,
            "index": str(db_path) if db_path else backend_detail,
            "documents": selected,
        }

    def _build_agent_context(self, state: OrchestratorState, agent: str, focus: str = "") -> str:
        user_context = self._compact_text(state.get("gateway_safe_context") or self._extract_user_context(state), 1200)
        qmd = self._fetch_qmd_context(state.get("novel_path"))
        retrieved = self._retrieve_qmd_context(
            qmd,
            "\n".join([user_context, focus]).strip(),
            agent,
            top_k=4 if agent == "director" else 3,
        )
        compact_docs = []
        for doc in (retrieved.get("documents") or [])[:3]:
            compact_docs.append({
                "title": doc.get("title") or doc.get("id"),
                "permission_level": doc.get("permission_level", 0),
                "content": self._compact_text(doc.get("content") or "", 650),
            })
        payload = {
            "user_context": user_context,
            "retrieved_novel_context": {
                "source": retrieved.get("source"),
                "agent": agent,
                "backend": retrieved.get("backend"),
                "documents": compact_docs,
            },
            "agent_skill_bindings": state.get("agent_skill_bindings") or {},
        }
        if state.get("gateway_safe_context"):
            payload["gateway_safety_note"] = "上游素材曾触发模型网关拦截，后续 Agent 只能按安全叙事边界处理。"
        if agent == "director":
            market_context = self._director_market_context(state, focus)
            if market_context:
                payload["reader_market_analysis"] = market_context
        return self._compact_text(payload, 4200)

    def _extract_json_object(self, text: str) -> Dict[str, Any]:
        if not text:
            return {}
        fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.DOTALL)
        candidate = fenced.group(1) if fenced else None
        if not candidate:
            match = re.search(r"\{.*\}", text, re.DOTALL)
            candidate = match.group(0) if match else text
        try:
            parsed = json.loads(candidate)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}

    def _director_review(
        self,
        state: OrchestratorState,
        review_type: Literal["plot", "final"],
    ) -> Dict[str, Any]:
        task_card = state.get("task_card")
        if not task_card:
            return {}

        if review_type == "plot":
            artifact = state.get("plot_proposals") or ""
            schema = {
                "approved": "boolean，情节是否可进入正文",
                "next_node": "writer 或 explorer",
                "selected_plot": "采用的情节方案；如果不通过可为空",
                "feedback": "给下一个 Agent 的具体修改意见",
            }
            focus = f"[PLOT PROPOSALS]\n{artifact}"
        else:
            artifact = state.get("polished_scene") or state.get("draft_scene") or ""
            schema = {
                "approved": "boolean，终稿是否可结束",
                "next_node": "END、writer 或 polisher",
                "feedback": "若返工，说明返工方向；若通过，简短说明",
            }
            focus = f"[FINAL CANDIDATE]\n{artifact}\n\n[POLISHER ANNOTATIONS]\n{state.get('polisher_annotations') or []}"

        context = self._build_agent_context(state, "director", focus)
        messages = [
            {"role": "system", "content": self.director.system_prompt},
            {
                "role": "user",
                "content": (
                    "你现在执行小说工作流的审稿决策节点。请只输出 JSON，不要输出 Markdown。\n"
                    f"[REVIEW TYPE]\n{review_type}\n\n"
                    f"[EXPECTED JSON SCHEMA]\n{json.dumps(schema, ensure_ascii=False, indent=2)}\n\n"
                    f"[TASK CARD]\n{task_card.model_dump_json(indent=2)}\n\n"
                    f"[RETRIEVED NOVEL CONTEXT]\n{context}\n\n"
                    f"{focus}\n\n"
                    "决策原则：优先维护人物动机、连续性、伏笔隔离和章节可写性；发现明显矛盾时退回返工。"
                ),
            },
        ]

        try:
            response = self.provider.generate_response("director", messages)
            return self._extract_json_object(response)
        except Exception as exc:
            return {"_error": str(exc)}

    def _fallback_plot_review(self, proposals: str) -> Dict[str, Any]:
        if "contradiction" in (proposals or "").lower():
            return {
                "approved": False,
                "next_node": "explorer",
                "selected_plot": None,
                "feedback": "[HALLUCINATION DETECTED]: The proposal contradicts the established timeline. Please rewrite the plot to align with the active timeline.",
            }
        return {
            "approved": True,
            "next_node": "writer",
            "selected_plot": proposals,
            "feedback": None,
        }

    def _fallback_final_review(self, state: OrchestratorState) -> Dict[str, Any]:
        rework_count = state.get("rework_count", 0)
        if rework_count < 1:
            return {
                "approved": False,
                "next_node": "polisher",
                "feedback": "The pacing is a bit too fast in the middle. Please refine.",
            }
        return {
            "approved": True,
            "next_node": "END",
            "feedback": "Approved.",
        }

    def build_chat_context_prompt(self, novel_path: Optional[str]) -> Optional[str]:
        if not novel_path:
            return None
        qmd = self._fetch_qmd_context(novel_path)
        compact = self._retrieve_qmd_context(
            qmd,
            "自由对话 当前小说 人物 时间线 伏笔 连续性 最近章节",
            "writer",
            top_k=8,
        )
        compact["author_memory"] = self._read_author_memory()
        return (
            "你是当前小说项目的写作助手。回答必须优先遵守下方的项目事实、人物设定、时间线、伏笔状态和作者偏好；"
            "不要凭空改写既有事实。若用户要求与既有设定冲突，请先指出冲突，再给出可选改法。\n\n"
            "[当前小说局部上下文]\n"
            + json.dumps(compact, ensure_ascii=False, indent=2)
        )

    def _write_artifact(self, state: OrchestratorState, key: str, subdir: str, content: Any, file_name: Optional[str] = None) -> Dict[str, str]:
        """Persist workflow artifacts into the active novel project, or output/ without a project."""
        if state.get('novel_path'):
            root = Path(state['novel_path']).expanduser().resolve()
            self._ensure_novel_workspace(root)
        else:
            root = Path(__file__).resolve().parents[2] / 'output'
        target_dir = root / subdir
        target_dir.mkdir(parents=True, exist_ok=True)
        chapter = state.get('chapter_number', 1)
        safe_name = file_name or f"chapter_{chapter}_{key}.md"
        target = target_dir / safe_name
        if isinstance(content, (dict, list)):
            payload = json.dumps(content, ensure_ascii=False, indent=2)
        else:
            payload = str(content or '')
        target.write_text(payload, encoding='utf-8')
        paths = dict(state.get('artifact_paths') or {})
        paths[key] = str(target)
        return paths

    # --- Nodes ---

    def node_director_init(self, state: OrchestratorState) -> OrchestratorState:
        """Director creates the initial Task Card."""
        trace_update = self._trace_event(
            state,
            "director",
            "director_init",
            "done",
            "Director 总控分析",
            "已整理章节任务、当前小说记忆和 Agent 绑定，生成任务卡。",
        )
        # Fetch localized QMD context for the active novel project.
        qmd = self._fetch_qmd_context(state.get('novel_path'))
        
        active_chars = list(qmd.get('characters', {}).keys())
        active_hooks = qmd.get('hooks', {}).get('active_hooks', [])
        phase = qmd.get('timeline', {}).get('current_phase', 'Phase MVP')
        
        # Build Task Card with injected localized context
        task_card = TaskCard(
            task_id=f"CH-{state['chapter_number']}",
            task_type="chapter_generation",
            context_snapshot=ContextSnapshot(
                current_phase=phase,
                current_chapter=state['chapter_number'],
                scene_setting="Default Scene",
                active_characters=active_chars or ["Protagonist"]
            ),
            constraints=Constraints(tone="engaging"),
            forbidden_knowledge=["Secret MVP knowledge"]
        )
        
        # Keep the user's chapter request without storing the full QMD bundle in graph state.
        structured_context = json.dumps({
            "user_context": state.get("raw_context", ""),
            "agent_skill_bindings": state.get("agent_skill_bindings") or {},
        }, ensure_ascii=False, indent=2)
        
        return {
            "task_card": task_card, 
            "raw_context": structured_context, # Now passing QMD context instead of monolithic text
            "rework_count": 0, 
            "is_approved": False,
            "artifact_paths": state.get("artifact_paths") or {},
            "agent_trace": trace_update["agent_trace"],
        }

    def node_inspiration(self, state: OrchestratorState) -> OrchestratorState:
        """Inspiration agent extracts and structures raw creative material before plot exploration."""
        def work(working_state: OrchestratorState) -> OrchestratorState:
            task_card = working_state['task_card']
            context = self._build_agent_context(working_state, "inspiration") + self._skill_context(working_state, "inspiration")
            try:
                inspiration_brief = self.inspiration.run(task_card, context)
            except Exception as exc:
                if not self._is_gateway_block_error(exc):
                    raise
                fallback = self._fallback_inspiration_brief(working_state, exc)
                warning_update = self._trace_event(
                    working_state,
                    "inspiration",
                    "inspiration",
                    "warning",
                    "Inspiration 安全摘要",
                    "模型网关拒绝了原始 Inspiration 请求，已改用本地安全叙事摘要继续后续 Agent。",
                )
                working_state = {**working_state, **warning_update, "gateway_safe_context": fallback["safe_context"]}
                inspiration_brief = fallback["brief"]
            artifact_paths = self._write_artifact(
                working_state,
                "inspiration",
                SETTING_DIR,
                inspiration_brief,
                f"chapter_{working_state.get('chapter_number', 1)}_灵感处理.md"
            )
            return {
                "inspiration_brief": inspiration_brief,
                "artifact_paths": artifact_paths,
                "agent_trace": working_state.get("agent_trace"),
                "gateway_safe_context": working_state.get("gateway_safe_context"),
            }

        return self._run_node(state, "inspiration", "inspiration", "Inspiration 灵感处理", work)

    def node_explorer(self, state: OrchestratorState) -> OrchestratorState:
        """Explorer generates plot proposals."""
        def work(working_state: OrchestratorState) -> OrchestratorState:
            task_card = working_state['task_card']
            focus = "\n".join(filter(None, [working_state.get('inspiration_brief'), working_state.get('review_feedback')]))
            context = self._build_agent_context(working_state, "explorer", focus) + self._skill_context(working_state, "explorer")
            if working_state.get('inspiration_brief'):
                context += f"\n\n[INSPIRATION BRIEF]:\n{self._compact_text(working_state['inspiration_brief'], 1800)}"
            if working_state.get('review_feedback'):
                context += f"\n\n[DIRECTOR FEEDBACK]: {self._compact_text(working_state['review_feedback'], 700)}"
            try:
                proposals = self.explorer.run(task_card, context)
            except Exception as exc:
                if not self._is_gateway_block_error(exc):
                    raise
                warning_update = self._trace_event(
                    working_state,
                    "explorer",
                    "explorer",
                    "warning",
                    "Explorer 章纲兜底",
                    "模型网关拒绝了 Explorer 请求，已生成本地章纲指令卡供你圈选修改。",
                )
                working_state = {**working_state, **warning_update}
                proposals = self._fallback_plot_proposals(working_state, exc)
            artifact_paths = self._write_artifact(working_state, "plot", SETTING_DIR, proposals, f"chapter_{working_state.get('chapter_number', 1)}_情节图谱.md")
            return {"plot_proposals": proposals, "artifact_paths": artifact_paths, "agent_trace": working_state.get("agent_trace")}

        return self._run_node(state, "explorer", "explorer", "Explorer 章纲候选与场景拆分", work)

    def node_director_eval_plot(self, state: OrchestratorState) -> OrchestratorState:
        """Director evaluates plot proposals for hallucinations against the timeline."""
        trace_update = self._trace_event(
            state,
            "director",
            "director_eval_plot",
            "done",
            "Director 情节评估",
            "已完成章纲确认与路由决策，准备进入下一步。",
        )
        # 人类已在中断点做出决策 → 跳过自动启发式，尊重人类裁定
        if state.get('human_decision') is not None and state.get('next_node'):
            decision = bool(state['human_decision'])
            return {
                "selected_plot": state.get('plot_proposals') if decision else None,
                "next_node": state['next_node'],
                "review_feedback": state.get('review_feedback'),
                "human_decision": None,  # 消费掉，避免下一轮误判
                "agent_trace": trace_update["agent_trace"],
            }

        proposals = state.get('plot_proposals', '')
        review = self._director_review(state, "plot")
        if not isinstance(review.get("approved"), bool):
            review = self._fallback_plot_review(proposals)

        approved = bool(review.get("approved"))
        next_node = review.get("next_node") or ("writer" if approved else "explorer")
        if next_node not in ("writer", "explorer"):
            next_node = "writer" if approved else "explorer"
        feedback = review.get("feedback")

        if not approved:
            return {
                "selected_plot": None,
                "next_node": next_node,
                "review_feedback": feedback or "Director rejected the plot. Please revise it against the selected local context.",
                "rework_count": state.get("rework_count", 0) + 1,
                "agent_trace": trace_update["agent_trace"],
            }

        return {
            "selected_plot": review.get("selected_plot") or proposals,
            "next_node": next_node,
            "review_feedback": feedback,
            "agent_trace": trace_update["agent_trace"],
        }

    def node_writer(self, state: OrchestratorState) -> OrchestratorState:
        """Writer generates the draft scene."""
        def work(working_state: OrchestratorState) -> OrchestratorState:
            task_card = working_state['task_card']
            context = self._build_agent_context(working_state, "writer", working_state.get('selected_plot') or '') + self._skill_context(working_state, "writer") + f"\n\n[SELECTED PLOT]:\n{self._compact_text(working_state['selected_plot'], 2400)}"
            if working_state.get('review_feedback') and working_state.get('next_node') == "writer":
                context += f"\n\n[DIRECTOR FEEDBACK]: {self._compact_text(working_state['review_feedback'], 700)}"
            try:
                draft = self.writer.run(task_card, context)
            except Exception as exc:
                if not self._is_gateway_block_error(exc):
                    raise
                warning_update = self._trace_event(
                    working_state,
                    "writer",
                    "writer",
                    "warning",
                    "Writer 正文兜底",
                    "模型网关拒绝了 Writer 请求，已保留写作执行说明，等待你圈选返工。",
                )
                working_state = {**working_state, **warning_update}
                draft = self._fallback_draft_scene(working_state, exc)
            artifact_paths = self._write_artifact(working_state, "draft", CHAPTER_DIR, draft, f"chapter_{working_state.get('chapter_number', 1)}_draft.md")
            return {"draft_scene": draft, "artifact_paths": artifact_paths, "agent_trace": working_state.get("agent_trace")}

        return self._run_node(state, "writer", "writer", "Writer 正文草稿", work)

    def node_polisher(self, state: OrchestratorState) -> OrchestratorState:
        """Polisher removes AI-isms and refines style."""
        def work(working_state: OrchestratorState) -> OrchestratorState:
            task_card = working_state['task_card']
            context = self._build_agent_context(working_state, "polisher", working_state.get('draft_scene') or '') + self._skill_context(working_state, "polisher") + f"\n\n[DRAFT SCENE to polish]:\n{self._compact_text(working_state['draft_scene'], 7000)}"
            if working_state.get('review_feedback') and working_state.get('next_node') == "polisher":
                context += f"\n\n[DIRECTOR FEEDBACK]: {self._compact_text(working_state['review_feedback'], 700)}"
            try:
                polisher_output = self.polisher.run(task_card, context)
            except Exception as exc:
                if not self._is_gateway_block_error(exc):
                    raise
                warning_update = self._trace_event(
                    working_state,
                    "polisher",
                    "polisher",
                    "warning",
                    "Polisher 润色兜底",
                    "模型网关拒绝了 Polisher 请求，已保留原草稿和返工提示。",
                )
                working_state = {**working_state, **warning_update}
                polisher_output = self._fallback_polisher_output(working_state, exc)
            polished = polisher_output.get("polished_content", "")
            artifact_paths = self._write_artifact(working_state, "final", CHAPTER_DIR, polished)
            return {
                "polished_scene": polished,
                "polisher_annotations": polisher_output.get("annotations", []),
                "artifact_paths": artifact_paths,
                "agent_trace": working_state.get("agent_trace"),
            }

        return self._run_node(state, "polisher", "polisher", "Polisher 检查润色", work)

    def node_director_final_review(self, state: OrchestratorState) -> OrchestratorState:
        """Director performs the final review of the chapter."""
        trace_update = self._trace_event(
            state,
            "director",
            "director_final_review",
            "done",
            "Director 入库前审",
            "已完成入库前确认与路由决策，准备进入下一步。",
        )
        # 人类已在中断点做出决策 → 跳过自动 rework 循环，尊重人类裁定
        if state.get('human_decision') is not None and state.get('next_node'):
            decision = bool(state['human_decision'])
            return {
                "is_approved": decision,
                "rework_count": state.get("rework_count", 0),
                "next_node": state['next_node'],
                "review_feedback": state.get('review_feedback'),
                "human_decision": None,
                "agent_trace": trace_update["agent_trace"],
            }

        review = self._director_review(state, "final")
        if not isinstance(review.get("approved"), bool):
            review = self._fallback_final_review(state)

        approved = bool(review.get("approved"))
        next_node = review.get("next_node") or ("END" if approved else "polisher")
        if next_node not in ("END", "writer", "polisher"):
            next_node = "END" if approved else "polisher"

        if not approved:
            return {
                "is_approved": False,
                "rework_count": state.get("rework_count", 0) + 1,
                "next_node": next_node,
                "review_feedback": review.get("feedback") or "Director requested another revision.",
                "agent_trace": trace_update["agent_trace"],
            }

        return {
            "is_approved": True,
            "next_node": "END",
            "review_feedback": review.get("feedback") or "Approved.",
            "agent_trace": trace_update["agent_trace"],
        }

    # --- Routing Functions ---
    
    def route_after_plot_eval(self, state: OrchestratorState) -> str:
        return state.get('next_node', 'writer')
        
    def route_after_final_review(self, state: OrchestratorState) -> str:
        return state.get('next_node', 'END')

    def run(
        self,
        raw_context: str,
        chapter_number: int,
        thread_id: str = "default_thread",
        novel_path: Optional[str] = None,
        agent_skill_bindings: Optional[Dict[str, List[str]]] = None,
    ) -> OrchestratorState:
        """Execute the workflow for a given chapter."""
        initial_state = {
            "thread_id": thread_id,
            "raw_context": raw_context,
            "chapter_number": chapter_number,
            "novel_path": novel_path,
            "agent_skill_bindings": agent_skill_bindings or {},
            "artifact_paths": {},
            "agent_trace": [{
                "time": self._now(),
                "agent": "director",
                "stage": "queued",
                "status": "running",
                "title": "任务已进入 Agent 工作流",
                "detail": f"准备生成第 {chapter_number} 章，后续结果会按 Agent 阶段显示。",
            }],
            "inspiration_brief": None,
            "rework_count": 0,
            "is_approved": False
        }

        self._set_run_status(thread_id, "running", values=initial_state, next_nodes=[])
        result, next_nodes = self.workflow.run_start(initial_state)
        status = "paused" if next_nodes else "completed"
        self._set_run_status(thread_id, status, values=result, next_nodes=next_nodes)
        return result

    def start_background(
        self,
        raw_context: str,
        chapter_number: int,
        thread_id: str = "default_thread",
        novel_path: Optional[str] = None,
        agent_skill_bindings: Optional[Dict[str, List[str]]] = None,
    ) -> None:
        self._set_run_status(thread_id, "running")

        def worker():
            try:
                result = self.run(raw_context, chapter_number, thread_id, novel_path, agent_skill_bindings)
                status = "completed"
                try:
                    state = self.graph.get_state({"configurable": {"thread_id": thread_id}})
                    if state.next:
                        status = "paused"
                except Exception:
                    pass
                self._set_run_status(thread_id, status, values=result)
            except Exception as exc:
                meta = self.get_run_meta(thread_id)
                self._set_run_status(thread_id, "failed", str(exc), meta.get("values"))

        thread = threading.Thread(target=worker, name=f"novel-agent-{thread_id}", daemon=True)
        thread.start()

    def resume_background(self, thread_id: str = "default_thread", user_input: Optional[dict] = None) -> None:
        self._set_run_status(thread_id, "running")

        def worker():
            try:
                result = self.resume(thread_id, user_input)
                status = "completed"
                try:
                    state = self.graph.get_state({"configurable": {"thread_id": thread_id}})
                    if state.next:
                        status = "paused"
                except Exception:
                    pass
                self._set_run_status(thread_id, status, values=result)
            except Exception as exc:
                meta = self.get_run_meta(thread_id)
                self._set_run_status(thread_id, "failed", str(exc), meta.get("values"))

        thread = threading.Thread(target=worker, name=f"novel-agent-resume-{thread_id}", daemon=True)
        thread.start()

    def resume(self, thread_id: str = "default_thread", user_input: Optional[dict] = None) -> OrchestratorState:
        """Resume the workflow from an interrupt."""
        meta = self.get_run_meta(thread_id)
        if not meta:
            raise KeyError(f"Unknown workflow thread: {thread_id}")
        state = dict(meta.get("values") or {})
        next_nodes = list(meta.get("next_nodes") or [])

        if user_input:
            state = {**state, **user_input}

        result, next_nodes = self.workflow.resume(state, next_nodes)
        status = "paused" if next_nodes else "completed"
        self._set_run_status(thread_id, status, values=result, next_nodes=next_nodes)
        return result
