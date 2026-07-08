import asyncio
import json
import tempfile
from pathlib import Path
from unittest.mock import MagicMock
from fastapi.testclient import TestClient

# 必须在 import server 之前就准备好 mock provider，否则全局 orchestrator
# 会用真实 litellm 调用，测试直接 500（无网络/无 key）。
def _build_mock_provider():
    mock_provider = MagicMock()
    def mock_generate(agent_name, messages):
        if agent_name == "polisher":
            return json.dumps({
                "polished_content": "刚才还晴空万里，转眼间却乌云密布...",
                "annotations": [
                    {"original": "这一刻", "suggestion": "转眼间", "reason": "AI常用连接词"}
                ]
            })
        return f"Output from {agent_name}"
    mock_provider.generate_response.side_effect = mock_generate
    return mock_provider

import server  # noqa: E402

# 替换全局 orchestrator 的 provider，让所有 agent 走 mock
_mock_provider = _build_mock_provider()
server.orchestrator.provider = _mock_provider
server.orchestrator.director.model_provider = _mock_provider
server.orchestrator.inspiration.model_provider = _mock_provider
server.orchestrator.explorer.model_provider = _mock_provider
server.orchestrator.writer.model_provider = _mock_provider
server.orchestrator.polisher.model_provider = _mock_provider

client = TestClient(server.app)

def test_api_workflow():
    print("1. Testing POST /api/v1/generate/start")
    start_response = client.post(
        "/api/v1/generate/start",
        json={"chapter_number": 1, "context": "The story begins in a dark forest...", "thread_id": "test_thread"}
    )
    if start_response.status_code != 200:
        print("Error Response:", start_response.json())
    assert start_response.status_code == 200
    print("Start Response:", start_response.json())
    
    print("\n2. Testing GET /api/v1/generate/status/test_thread")
    status_response = client.get("/api/v1/generate/status/test_thread")
    assert status_response.status_code == 200
    print("Status Response:", status_response.json())
    
    print("\n3. Testing POST /api/v1/generate/resume/test_thread")
    resume_response = client.post(
        "/api/v1/generate/resume/test_thread",
        json={"user_input": {"selected_plot": "This is a selected plot override."}}
    )
    assert resume_response.status_code == 200
    print("Resume Response:", resume_response.json())

def test_qmd_management_api():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        setting = root / "作品设定"
        chapters = root / "章节正文"
        characters = root / "角色档案"
        setting.mkdir()
        chapters.mkdir()
        characters.mkdir()
        (setting / "前文总结.md").write_text("苏眠进入旧楼，寻找陆昭。", encoding="utf-8")
        (setting / "伏笔.md").write_text("- 陆昭留下的纸条尚未解释。", encoding="utf-8")
        (chapters / "chapter_1.md").write_text("苏眠在旧楼楼梯口发现陆昭留下的纸条。", encoding="utf-8")
        (characters / "苏眠.json").write_text(
            json.dumps({"name": "苏眠", "goal": "寻找陆昭"}, ensure_ascii=False),
            encoding="utf-8",
        )

        status_response = client.post("/api/v1/qmd/status", json={"novel_path": str(root)})
        assert status_response.status_code == 200
        status_payload = status_response.json()
        assert status_payload["status"] == "success"
        assert status_payload["document_count"] > 0

        search_response = client.post(
            "/api/v1/qmd/search",
            json={"novel_path": str(root), "query": "旧楼 陆昭 纸条", "agent": "writer", "top_k": 3},
        )
        assert search_response.status_code == 200
        search_payload = search_response.json()
        assert search_payload["status"] == "success"
        assert search_payload["retrieval"]["documents"]
        assert search_payload["retrieval"]["backend"] in {"lite", "hammercui/qmd-python-cuda"}

        rebuild_response = client.post(
            "/api/v1/qmd/rebuild",
            json={"novel_path": str(root), "prepare_hammercui_collection": True},
        )
        assert rebuild_response.status_code == 200
        rebuild_payload = rebuild_response.json()
        assert rebuild_payload["status"] == "success"
        assert rebuild_payload["lite_index"]
        assert rebuild_payload["hammercui_collection"]
        print("[OK] QMD management API works.")

if __name__ == "__main__":
    test_api_workflow()
    test_qmd_management_api()
