import sqlite3
import json
import os
import math
from typing import List, Dict, Any, Optional, Tuple
from pydantic import BaseModel, Field
from rank_bm25 import BM25Plus
from core.qmd.embedding import EmbeddingProvider

class Document(BaseModel):
    id: str
    content: str
    permission_level: int = 0  # 0: public, 1: plot-restricted, 2: secret (forbidden)
    metadata: Dict[str, Any] = Field(default_factory=dict)

class QMDEngine:
    """
    Query, Memory, Document Engine.
    SQLite-backed memory engine with BM25 keyword retrieval and optional vector retrieval.
    """
    def __init__(
        self,
        db_path: str = ":memory:",
        use_vector: bool = False,
        embedding_provider: Optional[EmbeddingProvider] = None,
        vector_weight: float = 0.65,
    ):
        self.db_path = db_path
        self.use_vector = use_vector
        self.embedding_provider = embedding_provider or (EmbeddingProvider.from_config() if use_vector else None)
        self.vector_weight = max(0.0, min(1.0, vector_weight))
        self.documents: List[Document] = []
        self.embeddings: Dict[str, List[float]] = {}
        self.bm25: Optional[BM25Plus] = None
        
        self._init_db()
        self._load_from_db()

    def _init_db(self):
        """Initialize SQLite database for document storage."""
        self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
        cursor = self.conn.cursor()
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS documents (
                id TEXT PRIMARY KEY,
                content TEXT,
                permission_level INTEGER,
                metadata TEXT,
                embedding TEXT,
                embedding_signature TEXT
            )
        ''')
        cursor.execute("PRAGMA table_info(documents)")
        columns = {row[1] for row in cursor.fetchall()}
        if "embedding" not in columns:
            cursor.execute("ALTER TABLE documents ADD COLUMN embedding TEXT")
        if "embedding_signature" not in columns:
            cursor.execute("ALTER TABLE documents ADD COLUMN embedding_signature TEXT")
        self.conn.commit()

    def _load_from_db(self):
        """Load documents from SQLite into memory for BM25 indexing."""
        cursor = self.conn.cursor()
        cursor.execute("SELECT id, content, permission_level, metadata, embedding, embedding_signature FROM documents")
        rows = cursor.fetchall()
        
        self.documents = []
        self.embeddings = {}
        current_signature = self.embedding_provider.signature if self.embedding_provider else None
        for row in rows:
            doc = Document(
                id=row[0],
                content=row[1],
                permission_level=row[2],
                metadata=json.loads(row[3] or "{}")
            )
            self.documents.append(doc)
            if current_signature and row[4] and row[5] == current_signature:
                try:
                    self.embeddings[doc.id] = [float(x) for x in json.loads(row[4])]
                except Exception:
                    pass
            
        self._build_index()

    def _tokenize(self, text: str) -> List[str]:
        """Simple character-level tokenization suitable for Chinese text without extra dependencies."""
        return list(text.replace(" ", "").replace("\n", "").replace("　", ""))

    def _build_index(self):
        """Build BM25 Index."""
        if not self.documents:
            self.bm25 = None
            return
            
        tokenized_corpus = [self._tokenize(doc.content) for doc in self.documents]
        self.bm25 = BM25Plus(tokenized_corpus)

    def add_documents(self, docs: List[Document]):
        """Add documents to SQLite and rebuild in-memory indexes."""
        embeddings: Dict[str, List[float]] = {}
        signature = None
        if self.use_vector and self.embedding_provider and docs:
            signature = self.embedding_provider.signature
            vectors = self.embedding_provider.embed_texts([doc.content for doc in docs])
            embeddings = {doc.id: vector for doc, vector in zip(docs, vectors)}

        cursor = self.conn.cursor()
        for doc in docs:
            cursor.execute('''
                INSERT OR REPLACE INTO documents
                    (id, content, permission_level, metadata, embedding, embedding_signature)
                VALUES (?, ?, ?, ?, ?, ?)
            ''', (
                doc.id,
                doc.content,
                doc.permission_level,
                json.dumps(doc.metadata, ensure_ascii=False),
                json.dumps(embeddings.get(doc.id)) if doc.id in embeddings else None,
                signature if doc.id in embeddings else None,
            ))
        
        self.conn.commit()
        # Reload and rebuild
        self._load_from_db()

    def clear(self):
        cursor = self.conn.cursor()
        cursor.execute("DELETE FROM documents")
        self.conn.commit()
        self._load_from_db()

    def search(self, query: str, top_k: int = 3, permission_level: int = 0) -> List[Document]:
        """
        Search for relevant documents.
        Filters by permission_level (agent's clearance must be >= doc's permission_level).
        """
        if not self.documents or not self.bm25:
            return []
            
        # 1. Permission Filtering
        # We only consider documents that the current agent is allowed to see.
        allowed_indices = [
            i for i, doc in enumerate(self.documents)
            if doc.permission_level <= permission_level
        ]

        if not allowed_indices:
            return []

        # 2. Retrieval & Ranking
        tokenized_query = self._tokenize(query)
        bm25_scores = self.bm25.get_scores(tokenized_query)
        bm25_rank = self._normalize_scores([(idx, float(bm25_scores[idx])) for idx in allowed_indices])
        
        vector_rank: Dict[int, float] = {}
        if self.use_vector and self.embedding_provider and self.embeddings:
            query_vector = self.embedding_provider.embed_texts([query])[0]
            vector_scores: List[Tuple[int, float]] = []
            for idx in allowed_indices:
                doc = self.documents[idx]
                vector = self.embeddings.get(doc.id)
                if vector:
                    vector_scores.append((idx, self._cosine(query_vector, vector)))
            vector_rank = self._normalize_scores(vector_scores)

        # 3. Blend scores. With no vector hit, BM25 keeps the previous behavior.
        filtered_scores = []
        bm25_weight = 1.0 - self.vector_weight if vector_rank else 1.0
        vector_weight = self.vector_weight if vector_rank else 0.0
        for idx in allowed_indices:
            score = bm25_weight * bm25_rank.get(idx, 0.0) + vector_weight * vector_rank.get(idx, 0.0)
            if score > 0:
                filtered_scores.append((idx, score, bm25_rank.get(idx, 0.0), vector_rank.get(idx, 0.0)))
        
        # 4. Sort by score descending
        filtered_scores.sort(key=lambda x: x[1], reverse=True)
        
        # 5. Get Top K relevant results
        results = []
        for idx, score, bm25_score, vector_score in filtered_scores[:top_k]:
            doc = self.documents[idx]
            metadata = dict(doc.metadata)
            metadata.update({
                "qmd_score": round(score, 6),
                "bm25_score": round(bm25_score, 6),
                "vector_score": round(vector_score, 6),
            })
            results.append(Document(
                id=doc.id,
                content=doc.content,
                permission_level=doc.permission_level,
                metadata=metadata,
            ))
                
        return results

    def _normalize_scores(self, scores: List[Tuple[int, float]]) -> Dict[int, float]:
        positive = [(idx, max(0.0, score)) for idx, score in scores]
        max_score = max((score for _, score in positive), default=0.0)
        if max_score <= 0:
            return {}
        return {idx: score / max_score for idx, score in positive if score > 0}

    def _cosine(self, a: List[float], b: List[float]) -> float:
        if not a or not b:
            return 0.0
        n = min(len(a), len(b))
        dot = sum(a[i] * b[i] for i in range(n))
        if n == len(a) == len(b):
            return dot
        norm_a = math.sqrt(sum(x * x for x in a[:n]))
        norm_b = math.sqrt(sum(x * x for x in b[:n]))
        if norm_a <= 0 or norm_b <= 0:
            return 0.0
        return dot / (norm_a * norm_b)

    def close(self):
        self.conn.close()
