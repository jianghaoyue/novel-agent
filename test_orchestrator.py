import unittest
import json
import tempfile
from pathlib import Path
from unittest.mock import MagicMock, patch
from core.engine.orchestrator import NovelOrchestrator, OrchestratorState
from core.engine.task_card import TaskCard, ContextSnapshot, Constraints
from core.models.provider import ModelProvider
from core.qmd.engine import Document

class TestOrchestrator(unittest.TestCase):
    def setUp(self):
        self.mock_provider = MagicMock(spec=ModelProvider)
        # Configure mock provider to simply return what stage it's at based on the agent name
        def mock_generate(agent_name, messages):
            return f"Output from {agent_name}"
        self.mock_provider.generate_response.side_effect = mock_generate

    def test_orchestrator_flow(self):
        orchestrator = NovelOrchestrator(self.mock_provider)
        
        # Run the orchestrator (stops before director_eval_plot)
        state1 = orchestrator.run(
            raw_context="The story begins in a dark forest...",
            chapter_number=1,
            thread_id="test_1"
        )
        
        # Resume 1 (stops before director_final_review)
        state2 = orchestrator.resume(thread_id="test_1")
        
        # Resume 2 (director_final_review rejects, loops to polisher, stops before director_final_review again)
        state3 = orchestrator.resume(thread_id="test_1")
        
        # Resume 3 (director_final_review approves, goes to END)
        final_state = orchestrator.resume(thread_id="test_1")
        
        # Verify the flow completed
        self.assertTrue(final_state["is_approved"])
        self.assertGreaterEqual(final_state["rework_count"], 1)
        
        # Verify outputs were generated
        self.assertIn("Output from explorer", final_state["plot_proposals"])
        self.assertIn("Output from writer", final_state["draft_scene"])
        self.assertIn("Output from polisher", final_state["polished_scene"])
        
        print("[OK] PocketFlow orchestration complete with pauses and simulated rework loop!")

    def test_pocketflow_start_pauses_before_plot_review(self):
        orchestrator = NovelOrchestrator(self.mock_provider)

        state = orchestrator.run(
            raw_context="下一章生成，4500-5000字。",
            chapter_number=11,
            thread_id="test_pocketflow_start",
        )
        meta = orchestrator.get_run_meta("test_pocketflow_start")

        self.assertEqual(meta.get("status"), "paused")
        self.assertEqual(meta.get("next_nodes"), ["director_eval_plot"])
        self.assertIn("Output from explorer", state.get("plot_proposals", ""))
        self.assertFalse(state.get("draft_scene"))

    def test_pocketflow_resume_plot_approval_pauses_before_final_review(self):
        orchestrator = NovelOrchestrator(self.mock_provider)
        orchestrator.run(
            raw_context="下一章生成，4500-5000字。",
            chapter_number=12,
            thread_id="test_pocketflow_resume_plot",
        )

        state = orchestrator.resume(
            thread_id="test_pocketflow_resume_plot",
            user_input={
                "human_decision": True,
                "next_node": "writer",
                "review_feedback": "章纲通过，进入正文。",
            },
        )
        meta = orchestrator.get_run_meta("test_pocketflow_resume_plot")

        self.assertEqual(meta.get("status"), "paused")
        self.assertEqual(meta.get("next_nodes"), ["director_final_review"])
        self.assertIn("Output from writer", state.get("draft_scene", ""))
        self.assertIn("Output from polisher", state.get("polished_scene", ""))

    def test_pocketflow_final_approval_completes(self):
        orchestrator = NovelOrchestrator(self.mock_provider)
        orchestrator.run(
            raw_context="下一章生成，4500-5000字。",
            chapter_number=13,
            thread_id="test_pocketflow_final",
        )
        orchestrator.resume(
            thread_id="test_pocketflow_final",
            user_input={
                "human_decision": True,
                "next_node": "writer",
                "review_feedback": "章纲通过，进入正文。",
            },
        )

        state = orchestrator.resume(
            thread_id="test_pocketflow_final",
            user_input={
                "human_decision": True,
                "next_node": "END",
                "review_feedback": "终稿通过。",
            },
        )
        meta = orchestrator.get_run_meta("test_pocketflow_final")

        self.assertEqual(meta.get("status"), "completed")
        self.assertEqual(meta.get("next_nodes"), [])
        self.assertTrue(state.get("is_approved"))

    def test_hallucination_detection(self):
        orchestrator = NovelOrchestrator(self.mock_provider)
        
        # Override mock provider specifically for explorer to return "contradiction"
        def mock_generate_hallucination(agent_name, messages):
            if agent_name == "explorer":
                return "This plot has a contradiction with the timeline."
            return f"Output from {agent_name}"
        self.mock_provider.generate_response.side_effect = mock_generate_hallucination
        
        # Run the orchestrator (stops before director_eval_plot)
        state1 = orchestrator.run(
            raw_context="Context",
            chapter_number=2,
            thread_id="test_hallucination"
        )
        
        # The state should contain the proposal with "contradiction"
        self.assertIn("contradiction", state1.get("plot_proposals", "").lower())
        
        # Resume 1. It should evaluate plot, detect hallucination, route back to explorer, 
        # run explorer again, and then stop before director_eval_plot again.
        state2 = orchestrator.resume(thread_id="test_hallucination")
        
        # The rework count should have increased
        self.assertEqual(state2.get("rework_count"), 1)
        self.assertIn("HALLUCINATION DETECTED", state2.get("review_feedback", ""))
        print("[OK] Hallucination detection loop tested successfully!")

    def test_director_json_plot_review(self):
        orchestrator = NovelOrchestrator(self.mock_provider)
        def mock_director_json(agent_name, messages):
            if agent_name == "director":
                return json.dumps({
                    "approved": True,
                    "next_node": "writer",
                    "selected_plot": "采用 B 方案，保留伏笔。",
                    "feedback": "可进入正文。"
                }, ensure_ascii=False)
            return f"Output from {agent_name}"
        self.mock_provider.generate_response.side_effect = mock_director_json

        state = {
            "raw_context": "请写第 3 章",
            "chapter_number": 3,
            "novel_path": None,
            "agent_skill_bindings": {},
            "task_card": TaskCard(
                task_id="CH-3",
                task_type="chapter_generation",
                context_snapshot=ContextSnapshot(
                    current_phase="第一阶段",
                    current_chapter=3,
                    scene_setting="室内",
                    active_characters=["苏眠"],
                ),
                constraints=Constraints(tone="克制"),
                forbidden_knowledge=[],
            ),
            "plot_proposals": "A/B/C 三个方案",
            "rework_count": 0,
            "is_approved": False,
        }

        result = orchestrator.node_director_eval_plot(state)
        self.assertEqual(result["next_node"], "writer")
        self.assertEqual(result["selected_plot"], "采用 B 方案，保留伏笔。")
        self.assertEqual(result["review_feedback"], "可进入正文。")
        self.mock_provider.generate_response.assert_called_with("director", unittest.mock.ANY)
        print("[OK] Director JSON plot review used successfully!")

    def test_chat_context_prompt_is_readable_and_localized(self):
        orchestrator = NovelOrchestrator(self.mock_provider)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            setting = root / "作品设定"
            characters = root / "角色档案"
            chapters = root / "章节正文"
            setting.mkdir()
            characters.mkdir()
            chapters.mkdir()
            (setting / "前文总结.md").write_text("苏眠已经抵达旧楼。", encoding="utf-8")
            (setting / "timeline_summary.json").write_text(json.dumps({
                "current_phase": "旧楼阶段",
                "recent_chapters": ["苏眠抵达旧楼"],
            }, ensure_ascii=False), encoding="utf-8")
            (characters / "苏眠.json").write_text(json.dumps({
                "name": "苏眠",
                "goal": "救陆昭",
            }, ensure_ascii=False), encoding="utf-8")

            prompt = orchestrator.build_chat_context_prompt(str(root))

        self.assertIn("你是当前小说项目的写作助手", prompt)
        self.assertIn("当前小说局部上下文", prompt)
        self.assertIn("documents", prompt)
        self.assertIn("苏眠", prompt)
        self.assertNotIn("????????", prompt)
        print("[OK] Chat context prompt is readable and localized!")

    def test_project_qmd_vector_index_is_used(self):
        orchestrator = NovelOrchestrator(self.mock_provider)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            setting = root / "作品设定"
            characters = root / "角色档案"
            chapters = root / "章节正文"
            setting.mkdir()
            characters.mkdir()
            chapters.mkdir()
            (setting / "前文总结.md").write_text("苏眠进入旧楼，寻找陆昭。", encoding="utf-8")
            (chapters / "chapter_1.md").write_text("苏眠在旧楼楼梯口发现陆昭留下的纸条。", encoding="utf-8")
            (characters / "苏眠.json").write_text(json.dumps({"name": "苏眠", "goal": "寻找陆昭"}, ensure_ascii=False), encoding="utf-8")

            qmd = orchestrator._fetch_qmd_context(str(root))
            result = orchestrator._retrieve_qmd_context(qmd, "旧楼 陆昭 纸条", "writer", top_k=3)

            index_path = root / ".novel-agent" / "qmd" / "qmd.sqlite"
            meta_path = root / ".novel-agent" / "qmd" / "qmd_meta.json"
            self.assertTrue(index_path.exists())
            self.assertTrue(meta_path.exists())
            self.assertEqual(result["index"], str(index_path))
            self.assertTrue(result["documents"])
            self.assertTrue(any("陆昭" in doc["content"] for doc in result["documents"]))
        print("[OK] Project QMD vector index is used!")

    def test_hammercui_qmd_backend_is_preferred_when_available(self):
        orchestrator = NovelOrchestrator(self.mock_provider)

        class FakeHammercuiAdapter:
            enabled = True
            last_collection_path = "fake-hammercui-collection"
            last_error = None

            def search(self, novel_path, documents, query, top_k, permission_level, fingerprint=None):
                return [
                    Document(
                        id="hammercui-hit",
                        content="苏眠在旧楼找到陆昭留下的纸条。",
                        permission_level=0,
                        metadata={"title": "真实 QMD 命中", "hammercui_qmd_score": 0.91},
                    )
                ]

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            setting = root / "作品设定"
            characters = root / "角色档案"
            chapters = root / "章节正文"
            setting.mkdir()
            characters.mkdir()
            chapters.mkdir()
            (setting / "前文总结.md").write_text("苏眠进入旧楼。", encoding="utf-8")
            (chapters / "chapter_1.md").write_text("陆昭留下纸条。", encoding="utf-8")

            qmd = orchestrator._fetch_qmd_context(str(root))
            with patch("core.engine.orchestrator.HammercuiQMDAdapter", return_value=FakeHammercuiAdapter()):
                result = orchestrator._retrieve_qmd_context(qmd, "旧楼 陆昭 纸条", "writer", top_k=3)

            self.assertEqual(result["backend"], "hammercui/qmd-python-cuda")
            self.assertEqual(result["backend_detail"], "fake-hammercui-collection")
            self.assertEqual(result["documents"][0]["id"], "hammercui-hit")
            self.assertEqual(result["documents"][0]["score"], 0.91)
        print("[OK] Hammercui QMD backend is preferred when available!")

if __name__ == "__main__":
    unittest.main()
