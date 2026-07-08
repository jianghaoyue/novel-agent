import unittest
from unittest.mock import MagicMock
from core.agents import InspirationAgent, DirectorAgent, ExplorerAgent, WriterAgent, PolisherAgent
from core.engine.task_card import TaskCard, ContextSnapshot, Constraints
from core.models.provider import ModelProvider

class TestAgents(unittest.TestCase):
    def setUp(self):
        self.mock_provider = MagicMock(spec=ModelProvider)
        self.mock_provider.generate_response.return_value = "Mocked Response"
        
        self.task_card = TaskCard(
            task_id="T001",
            task_type="test",
            context_snapshot=ContextSnapshot(
                current_phase="Phase 1",
                current_chapter=1,
                scene_setting="Room",
                active_characters=["Alice"]
            ),
            constraints=Constraints(tone="Mysterious"),
            forbidden_knowledge=["Secret info"]
        )
        self.raw_context = "Alice found some Secret info."

    def test_inspiration_agent(self):
        agent = InspirationAgent(self.mock_provider)
        response = agent.run(self.task_card, self.raw_context)
        self.assertEqual(response, "Mocked Response")
        self.mock_provider.generate_response.assert_called()
        # Verify isolation was applied in the call
        call_args = self.mock_provider.generate_response.call_args
        messages = call_args[0][1]
        self.assertNotIn("Secret info", messages[1]["content"])
        self.assertIn("[REDACTED]", messages[1]["content"])
        print("✓ InspirationAgent test passed")

    def test_director_agent(self):
        agent = DirectorAgent(self.mock_provider)
        response = agent.run(self.task_card, self.raw_context)
        self.assertEqual(response, "Mocked Response")
        print("✓ DirectorAgent test passed")

    def test_explorer_agent(self):
        agent = ExplorerAgent(self.mock_provider)
        response = agent.run(self.task_card, self.raw_context)
        self.assertEqual(response, "Mocked Response")
        print("✓ ExplorerAgent test passed")

    def test_writer_agent(self):
        agent = WriterAgent(self.mock_provider)
        # Mock provider to return content with inner_monologue
        self.mock_provider.generate_response.return_value = "<inner_monologue>\nI should write this scene carefully.\n</inner_monologue>\nActual scene content."
        response = agent.run(self.task_card, self.raw_context)
        self.assertEqual(response, "Actual scene content.")
        print("✓ WriterAgent test passed")

    def test_polisher_agent(self):
        agent = PolisherAgent(self.mock_provider)
        response = agent.run(self.task_card, self.raw_context)
        self.assertEqual(response, "Mocked Response")
        print("✓ PolisherAgent test passed")

if __name__ == "__main__":
    unittest.main()
