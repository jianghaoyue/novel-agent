import unittest
import os
from core.memory.db import MemoryDB
from core.agents.base import BaseAgent
from unittest.mock import MagicMock
from core.models.provider import ModelProvider

class TestMemoryAndSkills(unittest.TestCase):
    def test_memory_db(self):
        db = MemoryDB() # Uses :memory:
        
        # Test Timeline
        db.add_timeline_event(1, "晚上8点", "主角发现了秘密", ["林枫", "苏眠"], "改变了主线走向")
        timeline = db.get_timeline()
        self.assertEqual(len(timeline), 1)
        self.assertEqual(timeline[0]["chapter"], 1)
        self.assertEqual(timeline[0]["characters"][0], "林枫")
        
        # Test Suspense
        db.add_suspense("H001", "深坑", 1, "谁杀死了村长？")
        active = db.get_active_suspense()
        self.assertEqual(len(active), 1)
        self.assertEqual(active[0]["id"], "H001")
        
        db.resolve_suspense("H001", 2)
        active_after = db.get_active_suspense()
        self.assertEqual(len(active_after), 0)
        
        print("✓ MemoryDB tests passed")

    def test_skill_loading(self):
        mock_provider = MagicMock(spec=ModelProvider)
        agent = BaseAgent("test", mock_provider)
        
        # Create a dummy skill file to load
        os.makedirs("test_skills_dir", exist_ok=True)
        with open("test_skills_dir/dummy.md", "w", encoding="utf-8") as f:
            f.write("Dummy skill content")
            
        agent.load_skills(["dummy"], skills_dir="test_skills_dir")
        
        self.assertIn("=== SKILL: dummy ===", agent.system_prompt)
        self.assertIn("Dummy skill content", agent.system_prompt)
        
        print("✓ Skill loading tests passed")

if __name__ == "__main__":
    unittest.main()
