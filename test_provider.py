import sys
import os

sys.path.insert(0, os.path.abspath(os.path.dirname(__file__)))

from core.models.provider import ModelProvider
from unittest.mock import patch, MagicMock

@patch('core.models.provider.litellm.completion')
def test_provider_routing(mock_completion):
    mock_response = MagicMock()
    mock_response.choices = [MagicMock()]
    mock_response.choices[0].message.content = "mocked response"
    mock_completion.return_value = mock_response

    provider = ModelProvider(config_path="config.json")
    msg = [{"role": "user", "content": "hello"}]

    # Agent -> expected litellm model string & temperature
    cases = [
        ("inspiration", "gpt-4o",                              0.9),
        ("director",    "anthropic/claude-3-5-sonnet-20241022", 0.7),
        ("explorer",    "gpt-4o",                              0.85),
        ("writer",      "gpt-4o",                              0.8),
        ("polisher",    "gpt-4o-mini",                         0.6),
    ]

    for agent_name, expected_model, expected_temp in cases:
        provider.generate_response(agent_name, msg)
        mock_completion.assert_called_with(
            model=expected_model,
            messages=msg,
            temperature=expected_temp
        )
        print(f"  [OK] {agent_name:12s} -> {expected_model}")

    print("\nAll routing tests passed!")

if __name__ == "__main__":
    test_provider_routing()
