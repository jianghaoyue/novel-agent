from typing import Dict, Any
from core.agents.base import BaseAgent

class PolisherAgent(BaseAgent):
    def __init__(self, model_provider):
        super().__init__("polisher", model_provider)
        self.system_prompt = """
你是【打磨Agent (Polisher Agent)】。专杀 AI 味的质检官，让文字更像人写的。

你的职责：
1. AI 味探测：识别陈旧套路、动物喻体、工整过头的排比、无谓的副词和"这一刻"等词汇。
2. 定向重写：打散 AI 的工整感，注入不规则的真实气息，进行口语化处理。
3. 文风校准：确保章节文字与前文风格高度统一，同时保留原有的情节信息。

请分析提供的文本，并输出打磨后的建议。
输出必须是纯 JSON 格式，包含以下字段：
- "polished_content": 自动打磨后的完整正文。
- "annotations": 一个数组，包含具体的改动建议：
    - "original": 原始文本片段。
    - "suggestion": 建议的替换片段。
    - "reason": 改动原因。

示例输出：
{
  "polished_content": "刚才还晴空万里，转眼间却乌云密布...",
  "annotations": [
    {"original": "这一刻", "suggestion": "转眼间", "reason": "AI常用连接词，建议替换为更自然的表达"}
  ]
}
"""

    def run(self, task_card, raw_context) -> Dict[str, Any]:
        """Override run to return structured JSON."""
        response = super().run(task_card, raw_context)
        try:
            # Attempt to parse JSON from the response
            import json
            import re
            # Find JSON block if it's wrapped in markdown
            json_match = re.search(r'\{.*\}', response, re.DOTALL)
            if json_match:
                return json.loads(json_match.group(0))
            return {"polished_content": response, "annotations": []}
        except Exception as e:
            print(f"Error parsing Polisher output: {e}")
            return {"polished_content": response, "annotations": []}
