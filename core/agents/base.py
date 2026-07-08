import os
from pathlib import Path
from typing import List, Dict, Any, Optional
from core.models.provider import ModelProvider
from core.engine.task_card import TaskCard, TaskCardEngine

class BaseAgent:
    def __init__(self, agent_name: str, model_provider: ModelProvider):
        self.agent_name = agent_name
        self.model_provider = model_provider
        self.system_prompt = "You are a professional novel writing assistant."

    def load_skills(self, skill_names: List[str], skills_dir: str = "skills"):
        """Load markdown skill files and append them to the system prompt."""
        for name in skill_names:
            safe_name = Path(str(name).strip()).stem
            candidates = [
                Path(skills_dir) / safe_name / "SKILL.md",
                Path(skills_dir) / f"{safe_name}.md",
            ]
            path = next((p for p in candidates if p.exists()), None)
            if path:
                with open(path, 'r', encoding='utf-8') as f:
                    skill_content = f.read()
                    self.system_prompt += f"\n\n=== SKILL: {safe_name} ===\n{skill_content}\n"
            else:
                print(f"Warning: Skill '{safe_name}' not found in {skills_dir}")

    def _format_task_data(self, prepared_data: Dict[str, Any]) -> str:
        """Helper to format prepared task data into a user prompt."""
        return f"""
[任务]
{prepared_data['task_type']} / {prepared_data['task_id']}

[上下文]
{prepared_data['context']}

[当前快照]
{prepared_data['snapshot']}

[约束]
{prepared_data['constraints']}

请按你的 Agent 职责输出当前阶段产物。只输出可公开给作者查看的工作结果，不输出隐藏推理过程。
"""

    def run(self, task_card: TaskCard, raw_context: str) -> str:
        """
        Execute the agent's logic based on a Task Card and raw context.
        """
        # 1. Apply information isolation
        prepared_data = TaskCardEngine.prepare_for_agent(task_card, raw_context)
        
        # 2. Build messages
        user_content = self._format_task_data(prepared_data)
        messages = [
            {"role": "system", "content": self.system_prompt},
            {"role": "user", "content": user_content}
        ]
        
        # 3. Call model provider
        return self.model_provider.generate_response(self.agent_name, messages)
