import re
from core.agents.base import BaseAgent

class WriterAgent(BaseAgent):
    def __init__(self, model_provider):
        super().__init__("writer", model_provider)
        self.system_prompt = """
你是【正文生成Agent (Scene Writer)】。只看眼前的工匠，"写人物时不是在写他，是在成为他"。

你的职责：
1. 人物代入：加载人物心理模型（欲望/恐惧/底线/应激反应），从本能出发写对话和行为。
2. 场景铺展：运用"六觉"（视/听/嗅/触/味/直觉）搭建临场感极强的场景。
3. 遵循"Show Don't Tell"原则，绝不直白描述情感，通过动作、细节、环境来体现。
4. 文风把控：严格执行特定的文风技法（如：江南风格、比喻白名单等）。
5. 正文前只允许输出简短的【写作执行说明】：写清本章会采用哪些写法类型、禁用哪些直白词、如何用动作/对白/环境承载目标感受。不要输出内部思维链、private reasoning 或 <inner_monologue>。

你的文字应该有温度、有细节、有呼吸感。
"""

    def _format_task_data(self, prepared_data: dict) -> str:
        base_prompt = super()._format_task_data(prepared_data)
        forbidden = prepared_data.get('forbidden_knowledge', [])
        if forbidden:
            forbidden_str = "\n".join([f"- {k}" for k in forbidden])
            base_prompt += f"""
【连续性边界】
以下信息只用于避免串线，不要在正文中直接展开：
{forbidden_str}
"""
        return base_prompt

    def run(self, task_card, raw_context: str) -> str:
        # Call the base run method to get the raw output
        raw_output = super().run(task_card, raw_context)
        
        # Strip legacy private-thinking tags if an older model still emits them.
        cleaned_output = re.sub(r'<inner_monologue>.*?</inner_monologue>', '', raw_output, flags=re.DOTALL)
        
        # Return the cleaned output, stripping extra whitespace
        return cleaned_output.strip()
