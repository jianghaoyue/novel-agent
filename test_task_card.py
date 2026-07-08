from core.engine.task_card import TaskCard, ContextSnapshot, Constraints, SuspenseHook, TaskCardEngine

def test_task_card_creation():
    hook = SuspenseHook(id="F001", type="深坑", content="主角的真实身世")
    snapshot = ContextSnapshot(
        current_phase="第一阶段",
        current_chapter=1,
        scene_setting="森林",
        active_characters=["林枫"],
        active_suspense_hooks=[hook]
    )
    constraints = Constraints(must_include=["遇到神秘老人"], tone="神秘")
    
    card = TaskCard(
        task_id="T001",
        task_type="plot_generation",
        context_snapshot=snapshot,
        constraints=constraints,
        forbidden_knowledge=["林枫其实是天神转世"]
    )
    
    assert card.task_id == "T001"
    assert card.forbidden_knowledge[0] == "林枫其实是天神转世"
    print("✓ TaskCard creation successful")

def test_information_isolation():
    forbidden = ["苏眠是厉鬼", "陆昭是反派"]
    raw_text = "苏眠是厉鬼，而陆昭是反派，林枫对此一无所知。"
    
    engine = TaskCardEngine()
    isolated = engine.isolate_content(raw_text, forbidden)
    
    assert "苏眠是厉鬼" not in isolated
    assert "陆昭是反派" not in isolated
    assert "[REDACTED]" in isolated
    assert isolated == "[REDACTED]，而[REDACTED]，林枫对此一无所知。"
    print("✓ Information isolation (redaction) successful")

def test_prepare_for_agent():
    card = TaskCard(
        task_id="T-42",
        task_type="scene_writing",
        context_snapshot=ContextSnapshot(
            current_phase="Phase 2", current_chapter=10, scene_setting="Castle", active_characters=["A", "B"]
        ),
        constraints=Constraints(tone="Dark"),
        forbidden_knowledge=["Secret Key"]
    )
    
    raw_context = "The Secret Key is hidden under the rug."
    prepared = TaskCardEngine.prepare_for_agent(card, raw_context)
    
    assert prepared["task_id"] == "T-42"
    assert "Secret Key" not in prepared["context"]
    assert "[REDACTED]" in prepared["context"]
    assert prepared["constraints"]["tone"] == "Dark"
    print("✓ Prepare for agent successful")

if __name__ == "__main__":
    try:
        test_task_card_creation()
        test_information_isolation()
        test_prepare_for_agent()
        print("\nAll Task Card tests passed!")
    except Exception as e:
        print(f"\nTest failed: {e}")
        exit(1)
