from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple

from core.engine.pocketflow_runtime import Flow, Node


class MethodNode(Node):
    """PocketFlow node wrapper around the existing orchestrator node methods."""

    def __init__(self, orchestrator: Any, method_name: str, action_field: Optional[str] = None):
        super().__init__()
        self.orchestrator = orchestrator
        self.method_name = method_name
        self.action_field = action_field

    def prep(self, shared: Dict[str, Any]) -> Dict[str, Any]:
        return dict(shared.get("state") or {})

    def exec(self, state: Dict[str, Any]) -> Dict[str, Any]:
        return getattr(self.orchestrator, self.method_name)(state)

    def post(self, shared: Dict[str, Any], prep_res: Dict[str, Any], exec_res: Dict[str, Any]) -> str:
        state = {**prep_res, **(exec_res or {})}
        shared["state"] = state
        if self.action_field:
            return str(state.get(self.action_field) or "default")
        return "default"


class PauseNode(Node):
    """Stop a PocketFlow run at a human review boundary."""

    def __init__(self, orchestrator: Any, stage: str, title: str, detail: str):
        super().__init__()
        self.orchestrator = orchestrator
        self.stage = stage
        self.title = title
        self.detail = detail

    def prep(self, shared: Dict[str, Any]) -> Dict[str, Any]:
        return dict(shared.get("state") or {})

    def exec(self, state: Dict[str, Any]) -> Dict[str, Any]:
        trace_update = self.orchestrator._trace_event(
            state,
            "director",
            self.stage,
            "paused",
            self.title,
            self.detail,
        )
        return trace_update

    def post(self, shared: Dict[str, Any], prep_res: Dict[str, Any], exec_res: Dict[str, Any]) -> str:
        state = {**prep_res, **(exec_res or {})}
        shared["state"] = state
        shared["next_nodes"] = [self.stage]
        return "pause"


class EndNode(Node):
    def prep(self, shared: Dict[str, Any]) -> Dict[str, Any]:
        return dict(shared.get("state") or {})

    def exec(self, state: Dict[str, Any]) -> Dict[str, Any]:
        return {}

    def post(self, shared: Dict[str, Any], prep_res: Dict[str, Any], exec_res: Dict[str, Any]) -> str:
        shared["state"] = {**prep_res, **(exec_res or {})}
        shared["next_nodes"] = []
        return "END"


class PocketFlowStateAdapter:
    """Compatibility shim for the existing status endpoint."""

    def __init__(self, orchestrator: Any):
        self.orchestrator = orchestrator

    def get_state(self, config: Dict[str, Any]):
        thread_id = (config or {}).get("configurable", {}).get("thread_id")
        meta = self.orchestrator.get_run_meta(thread_id)
        if not meta:
            raise KeyError(f"Unknown workflow thread: {thread_id}")
        return SimpleNamespace(
            values=meta.get("values") or {},
            next=tuple(meta.get("next_nodes") or []),
            tasks=[],
        )

    def update_state(self, config: Dict[str, Any], values: Dict[str, Any]):
        thread_id = (config or {}).get("configurable", {}).get("thread_id")
        meta = self.orchestrator.get_run_meta(thread_id)
        if not meta:
            raise KeyError(f"Unknown workflow thread: {thread_id}")
        merged = {**(meta.get("values") or {}), **(values or {})}
        self.orchestrator._set_run_status(
            thread_id,
            meta.get("status") or "running",
            meta.get("error"),
            merged,
            meta.get("next_nodes") or [],
        )
        return SimpleNamespace(values=merged, next=tuple(meta.get("next_nodes") or []), tasks=[])


class PocketNovelWorkflow:
    """PocketFlow implementation of the chapter generation workflow."""

    def __init__(self, orchestrator: Any):
        self.orchestrator = orchestrator
        self.start_flow = self._build_start_flow()
        self.plot_resume_flow = self._build_plot_resume_flow()
        self.final_resume_flow = self._build_final_resume_flow()
        self.state_adapter = PocketFlowStateAdapter(orchestrator)

    def run_start(self, initial_state: Dict[str, Any]) -> Tuple[Dict[str, Any], List[str]]:
        return self._run_flow(self.start_flow, initial_state)

    def resume(self, state: Dict[str, Any], next_nodes: Optional[List[str]]) -> Tuple[Dict[str, Any], List[str]]:
        next_nodes = next_nodes or []
        if "director_eval_plot" in next_nodes:
            return self._run_flow(self.plot_resume_flow, state)
        if "director_final_review" in next_nodes:
            return self._run_flow(self.final_resume_flow, state)
        return dict(state), []

    def _run_flow(self, flow: Flow, state: Dict[str, Any]) -> Tuple[Dict[str, Any], List[str]]:
        shared = {"state": dict(state), "next_nodes": []}
        flow.run(shared)
        return shared.get("state") or {}, list(shared.get("next_nodes") or [])

    def _build_start_flow(self) -> Flow:
        director_init = MethodNode(self.orchestrator, "node_director_init")
        inspiration = MethodNode(self.orchestrator, "node_inspiration")
        explorer = MethodNode(self.orchestrator, "node_explorer")
        pause_plot = PauseNode(
            self.orchestrator,
            "director_eval_plot",
            "Director 情节评估",
            "章纲候选已生成，等待你确认、圈选返工或进入正文生成。",
        )
        director_init >> inspiration >> explorer >> pause_plot
        return Flow(director_init)

    def _build_plot_resume_flow(self) -> Flow:
        director_eval = MethodNode(self.orchestrator, "node_director_eval_plot", "next_node")
        writer = MethodNode(self.orchestrator, "node_writer")
        polisher = MethodNode(self.orchestrator, "node_polisher")
        explorer = MethodNode(self.orchestrator, "node_explorer")
        pause_plot = PauseNode(
            self.orchestrator,
            "director_eval_plot",
            "Director 情节评估",
            "章纲候选已生成，等待你确认、圈选返工或进入正文生成。",
        )
        pause_final = PauseNode(
            self.orchestrator,
            "director_final_review",
            "Director 入库前审",
            "润色稿已生成，等待你确认成稿、圈选返工或退回修改。",
        )
        director_eval - "writer" >> writer
        director_eval - "explorer" >> explorer
        writer >> polisher >> pause_final
        explorer >> pause_plot
        return Flow(director_eval)

    def _build_final_resume_flow(self) -> Flow:
        final_review = MethodNode(self.orchestrator, "node_director_final_review", "next_node")
        writer = MethodNode(self.orchestrator, "node_writer")
        polisher = MethodNode(self.orchestrator, "node_polisher")
        pause_final = PauseNode(
            self.orchestrator,
            "director_final_review",
            "Director 入库前审",
            "润色稿已生成，等待你确认成稿、圈选返工或退回修改。",
        )
        end = EndNode()
        final_review - "writer" >> writer
        final_review - "polisher" >> polisher
        final_review - "END" >> end
        writer >> polisher
        polisher >> pause_final
        return Flow(final_review)
