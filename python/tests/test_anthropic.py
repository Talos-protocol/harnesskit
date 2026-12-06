from harnesskit.adapters.anthropic import model_id, to_anthropic_messages


def test_model_id():
    assert model_id("anthropic:claude-opus-5-5") == "claude-opus-5-5"


def test_thinking_echoed_only_to_same_model():
    thinking = {"type": "thinking", "thinking": "", "signature": "s1"}
    history = [
        {"role": "user", "parts": [{"type": "text", "text": "hi"}]},
        {"role": "assistant", "parts": [{"type": "opaque", "provider": "anthropic", "model": "claude-opus-5-5", "payload": thinking}, {"type": "tool_call", "id": "t1", "name": "add", "input": {"a": 1}}]},
        {"role": "tool", "parts": [{"type": "tool_result", "call_id": "t1", "content": [{"type": "text", "text": "1"}], "is_error": False}]},
    ]
    same = to_anthropic_messages(history, "claude-opus-5-5")
    assert same[1]["content"][0] == thinking
    assert same[2] == {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": "1"}], "is_error": False}]}
    assert len(to_anthropic_messages(history, "claude-sonnet-5-5")[1]["content"]) == 1
