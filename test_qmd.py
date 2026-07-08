import sys
import os
import shutil
import tempfile
import json
from pathlib import Path

# Add the current directory to path
sys.path.insert(0, os.path.abspath(os.path.dirname(__file__)))

from core.qmd.engine import QMDEngine, Document
from core.qmd.embedding import EmbeddingProvider
from core.qmd.hammercui_adapter import HammercuiQMDAdapter
from core.qmd.indexer import NovelQMDIndexer

def test_qmd_engine():
    print("Initializing QMD Engine (Memory Mode)...")
    engine = QMDEngine(db_path=":memory:")
    
    docs = [
        Document(id="doc1", content="主角林风在集市上买到了一枚看似普通的生锈戒指。", permission_level=0),
        Document(id="doc2", content="戒指中其实寄宿着一位远古大能的灵魂，正在沉睡。", permission_level=1),
        Document(id="doc3", content="林风的亲生父亲其实是当朝皇帝，这枚戒指是皇家信物，这个秘密绝不能被过早揭露。", permission_level=2)
    ]
    
    engine.add_documents(docs)
    print("Documents added to engine.")
    
    query = "戒指里有什么秘密？"
    
    # Test 1: Writer Agent (Clearance Level 0)
    print("\n--- Test 1: Writer Agent (Clearance: 0) ---")
    results = engine.search(query, top_k=2, permission_level=0)
    print(f"Results for query '{query}':")
    for r in results:
        print(f"  - [{r.id}] (Level {r.permission_level}): {r.content}")
    
    # Assert writer only sees doc1
    assert len(results) >= 1
    assert all(r.permission_level == 0 for r in results)
    assert any(r.id == "doc1" for r in results)
    print("[OK] Writer isolation successful.")

    # Test 2: Explorer Agent (Plot Planner) (Clearance Level 1)
    print("\n--- Test 2: Explorer Agent (Clearance: 1) ---")
    results = engine.search(query, top_k=3, permission_level=1)
    print(f"Results for query '{query}':")
    for r in results:
        print(f"  - [{r.id}] (Level {r.permission_level}): {r.content}")
        
    assert any(r.id == "doc2" for r in results)
    assert all(r.permission_level <= 1 for r in results)
    print("[OK] Explorer isolation successful.")

    # Test 3: Director Agent (Clearance Level 2)
    print("\n--- Test 3: Director Agent (Clearance: 2) ---")
    results = engine.search(query, top_k=3, permission_level=2)
    print(f"Results for query '{query}':")
    for r in results:
        print(f"  - [{r.id}] (Level {r.permission_level}): {r.content}")
        
    assert any(r.id == "doc3" for r in results)
    print("[OK] Director access successful.")

    engine.close()

def test_qmd_persistence():
    print("\n--- Test 4: SQLite Persistence ---")
    test_db = "test_qmd.db"
    if os.path.exists(test_db):
        os.remove(test_db)
        
    engine1 = QMDEngine(db_path=test_db)
    engine1.add_documents([
        Document(id="p1", content="This is a persistent document.", permission_level=0)
    ])
    engine1.close()
    
    engine2 = QMDEngine(db_path=test_db)
    results = engine2.search("persistent", permission_level=0)
    
    print(f"Loaded {len(engine2.documents)} documents from DB.")
    assert len(results) == 1
    assert results[0].id == "p1"
    print("[OK] Persistence successful.")
    
    engine2.close()
    os.remove(test_db)

def test_qmd_vector_search_hash_provider():
    print("\n--- Test 5: Hybrid Vector Search (Hash Provider) ---")
    provider = EmbeddingProvider({"provider": "hash", "dimensions": 128})
    engine = QMDEngine(db_path=":memory:", use_vector=True, embedding_provider=provider)
    engine.add_documents([
        Document(id="scene-old-building", content="苏眠抵达旧楼，发现陆昭留下的血迹和半截纸条。", permission_level=0),
        Document(id="scene-market", content="林风在集市买到生锈戒指。", permission_level=0),
        Document(id="secret-hook", content="陆昭真正隐瞒的是旧楼地下室的名单。", permission_level=1),
    ])

    results = engine.search("旧楼 陆昭 纸条", top_k=2, permission_level=0)
    assert results
    assert results[0].id == "scene-old-building"
    assert results[0].metadata.get("vector_score") is not None
    assert all(r.permission_level == 0 for r in results)
    engine.close()
    print("[OK] Hybrid vector search successful.")

def test_novel_qmd_indexer_builds_expected_docs():
    print("\n--- Test 6: Novel Project Indexer ---")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "作品设定").mkdir()
        (root / "章节正文").mkdir()
        (root / "角色档案").mkdir()

        (root / "章节正文" / "chapter_1.md").write_text(
            "苏眠走进旧楼。\n\n陆昭没有出现，只留下一个地址。",
            encoding="utf-8",
        )
        (root / "作品设定" / "前文总结.md").write_text("第一章：苏眠进入旧楼。", encoding="utf-8")
        (root / "作品设定" / "伏笔.md").write_text("- 陆昭留下的地址尚未解释。", encoding="utf-8")
        (root / "角色档案" / "苏眠.json").write_text(json.dumps({
            "name": "苏眠",
            "goal": "救陆昭",
            "relationships": {"陆昭": "被救对象"},
        }, ensure_ascii=False), encoding="utf-8")

        docs = NovelQMDIndexer(str(root)).build_documents()

    kinds = {doc.metadata.get("kind") for doc in docs}
    assert "chapter" in kinds
    assert "summary" in kinds
    assert "hook" in kinds
    assert "character" in kinds
    assert any("苏眠" in doc.content for doc in docs)
    print("[OK] Novel project indexer produced structured docs.")

def test_hammercui_qmd_adapter_parses_results_with_permissions():
    print("\n--- Test 7: Hammercui QMD Adapter Result Parsing ---")
    docs = [
        Document(id="public-doc", content="苏眠进入旧楼，发现陆昭留下的纸条。", permission_level=0, metadata={"title": "公开线索"}),
        Document(id="secret-doc", content="陆昭真正隐瞒的是地下室名单。", permission_level=1, metadata={"title": "隐藏伏笔"}),
    ]
    adapter = HammercuiQMDAdapter({"backend": "hammercui", "mode": "http"})
    response = {
        "results": [
            {
                "content": "陆昭真正隐瞒的是地下室名单。",
                "score": 0.99,
                "metadata": {"novel_agent_doc_id": "secret-doc", "permission_level": 1},
            },
            {
                "content": "苏眠进入旧楼，发现陆昭留下的纸条。",
                "score": 0.76,
                "metadata": {"novel_agent_doc_id": "public-doc", "permission_level": 0},
            },
        ]
    }

    writer_results = adapter.parse_results(response, {doc.id: doc for doc in docs}, permission_level=0, top_k=5)
    director_results = adapter.parse_results(response, {doc.id: doc for doc in docs}, permission_level=2, top_k=5)

    assert [doc.id for doc in writer_results] == ["public-doc"]
    assert [doc.id for doc in director_results] == ["secret-doc", "public-doc"]
    assert director_results[0].metadata.get("hammercui_qmd_score") == 0.99
    print("[OK] Hammercui QMD adapter parsing and permission filtering successful.")

if __name__ == "__main__":
    test_qmd_engine()
    test_qmd_persistence()
    test_qmd_vector_search_hash_provider()
    test_novel_qmd_indexer_builds_expected_docs()
    test_hammercui_qmd_adapter_parses_results_with_permissions()
    print("\n[OK] All QMD Engine tests passed successfully!")
