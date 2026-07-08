from typing import List, Dict, Any, Optional
from pydantic import BaseModel, Field

class SuspenseHook(BaseModel):
    id: str
    type: str  # e.g., "浅坑", "中坑", "深坑"
    content: str

class ContextSnapshot(BaseModel):
    current_phase: str
    current_chapter: int
    scene_setting: str
    active_characters: List[str]
    active_suspense_hooks: List[SuspenseHook] = []
    emotion_target: Optional[str] = None

class Constraints(BaseModel):
    must_include: List[str] = []
    must_not_do: List[str] = []
    tone: Optional[str] = None
    word_count_range: Optional[List[int]] = None

class TaskCard(BaseModel):
    task_id: str
    task_type: str  # e.g., "inspiration", "plot_generation", "scene_writing", "polishing"
    context_snapshot: ContextSnapshot
    constraints: Constraints
    forbidden_knowledge: List[str] = []

class TaskCardEngine:
    """
    Engine for managing Task Cards and performing information isolation.
    """
    
    @staticmethod
    def isolate_content(content: str, forbidden_knowledge: List[str], replacement: str = "[REDACTED]") -> str:
        """
        Scan the content and remove/mask any mentions of forbidden knowledge.
        A simple implementation uses string replacement.
        """
        isolated_content = content
        for secret in forbidden_knowledge:
            if not secret:
                continue
            # Case-insensitive replacement could be added here if needed
            isolated_content = isolated_content.replace(secret, replacement)
        return isolated_content

    @staticmethod
    def prepare_for_agent(task_card: TaskCard, raw_context: str) -> Dict[str, Any]:
        """
        Prepares the data for an agent by applying isolation logic to the raw context.
        Returns a dictionary that can be used to format the agent's prompt.
        """
        isolated_context = TaskCardEngine.isolate_content(
            raw_context, 
            task_card.forbidden_knowledge
        )
        
        # We also want to ensure the TaskCard itself doesn't leak forbidden knowledge 
        # to the agent if it's passed directly. 
        # In a real scenario, the 'forbidden_knowledge' list should probably 
        # NOT be sent to the agent itself in the prompt, or it should be 
        # used as a "Negative Constraint".
        
        return {
            "task_id": task_card.task_id,
            "task_type": task_card.task_type,
            "context": isolated_context,
            "constraints": task_card.constraints.model_dump(),
            "snapshot": task_card.context_snapshot.model_dump(),
            "forbidden_knowledge": task_card.forbidden_knowledge
        }
