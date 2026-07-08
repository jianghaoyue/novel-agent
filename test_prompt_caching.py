import sys, os
sys.path.insert(0, os.path.abspath(os.path.dirname(__file__)))

from core.models.provider import ModelProvider
from unittest.mock import patch, MagicMock

@patch('core.models.provider.litellm.completion')
def test_cache_control_applied_for_anthropic(mock_completion):
    mock_resp = MagicMock()
    mock_resp.choices = [MagicMock()]
    mock_resp.choices[0].message.content = "ok"
    mock_completion.return_value = mock_resp

    provider = ModelProvider(config_path="config.json")
    messages = [
        {"role": "system", "content": "You are a director agent with a very long system prompt."},
        {"role": "user",   "content": "evaluate this plot"}
    ]

    provider.generate_response("director", messages)

    call_kwargs = mock_completion.call_args[1]
    sys_msg = call_kwargs["messages"][0]

    # System content must be a list with cache_control
    assert isinstance(sys_msg["content"], list), "system content should be a list"
    assert sys_msg["content"][0]["cache_control"] == {"type": "ephemeral"}, "cache_control missing"
    assert sys_msg["content"][0]["text"] == messages[0]["content"], "text content mismatch"
    print("  [OK] Anthropic system prompt wrapped with cache_control")

@patch('core.models.provider.litellm.completion')
def test_cache_control_not_applied_for_openai(mock_completion):
    mock_resp = MagicMock()
    mock_resp.choices = [MagicMock()]
    mock_resp.choices[0].message.content = "ok"
    mock_completion.return_value = mock_resp

    provider = ModelProvider(config_path="config.json")
    messages = [
        {"role": "system", "content": "You are an explorer agent."},
        {"role": "user",   "content": "propose a plot"}
    ]

    provider.generate_response("explorer", messages)

    call_kwargs = mock_completion.call_args[1]
    sys_msg = call_kwargs["messages"][0]

    # OpenAI: content stays as plain string
    assert isinstance(sys_msg["content"], str), "OpenAI content should remain a string"
    print("  [OK] OpenAI system prompt unchanged (no cache_control)")

if __name__ == "__main__":
    test_cache_control_applied_for_anthropic()
    test_cache_control_not_applied_for_openai()
    print("\nAll prompt caching tests passed!")
