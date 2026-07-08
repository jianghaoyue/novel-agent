import hashlib
import json
import math
import os
from typing import Any, Dict, List, Optional


class EmbeddingProvider:
    """Configurable embedding provider with local, API, and offline hash modes."""

    def __init__(self, config: Optional[Dict[str, Any]] = None):
        self.config = config or {}
        self.provider = str(self.config.get("provider") or "hash").lower()
        self.model = str(self.config.get("model") or "").strip()
        self.base_url = str(self.config.get("base_url") or self.config.get("url") or "").strip()
        self.api_key = str(self.config.get("api_key") or self.config.get("key") or "").strip()
        self.dimensions = int(self.config.get("dimensions") or 256)
        self.batch_size = max(1, int(self.config.get("batch_size") or 16))
        self.fallback_hash = bool(self.config.get("fallback_hash", True))
        self._local_model = None

    @classmethod
    def from_config(cls, config_path: str = "config.json") -> "EmbeddingProvider":
        config: Dict[str, Any] = {}
        try:
            if os.path.exists(config_path):
                with open(config_path, "r", encoding="utf-8") as f:
                    config = json.load(f).get("embedding") or {}
        except Exception:
            config = {}
        return cls(config)

    @property
    def signature(self) -> str:
        return f"{self.provider}:{self.model or 'default'}:{self.dimensions}"

    def embed_texts(self, texts: List[str]) -> List[List[float]]:
        if not texts:
            return []
        try:
            if self.provider in {"local", "sentence-transformers", "sentence_transformers"}:
                return self._embed_local(texts)
            if self.provider in {"api", "openai", "litellm"}:
                return self._embed_api(texts)
            return self._embed_hash(texts)
        except Exception:
            if not self.fallback_hash:
                raise
            return self._embed_hash(texts)

    def _embed_local(self, texts: List[str]) -> List[List[float]]:
        if self._local_model is None:
            from sentence_transformers import SentenceTransformer

            if not self.model:
                raise ValueError("Local embedding model is not configured.")
            self._local_model = SentenceTransformer(self.model)

        vectors = self._local_model.encode(
            texts,
            batch_size=self.batch_size,
            normalize_embeddings=True,
            show_progress_bar=False,
        )
        return [self._normalize([float(x) for x in row]) for row in vectors]

    def _embed_api(self, texts: List[str]) -> List[List[float]]:
        import litellm

        if not self.model:
            raise ValueError("API embedding model is not configured.")
        kwargs: Dict[str, Any] = {"model": self.model, "input": texts}
        if self.base_url:
            kwargs["api_base"] = self.base_url
        if self.api_key:
            kwargs["api_key"] = self.api_key
        response = litellm.embedding(**kwargs)
        data = getattr(response, "data", None) or response.get("data", [])
        vectors = []
        for item in data:
            emb = getattr(item, "embedding", None)
            if emb is None and isinstance(item, dict):
                emb = item.get("embedding")
            vectors.append(self._normalize([float(x) for x in emb or []]))
        if len(vectors) != len(texts):
            raise RuntimeError("Embedding API returned an unexpected number of vectors.")
        return vectors

    def _embed_hash(self, texts: List[str]) -> List[List[float]]:
        return [self._hash_vector(text) for text in texts]

    def _hash_vector(self, text: str) -> List[float]:
        vector = [0.0] * self.dimensions
        normalized = " ".join(str(text or "").split())
        if not normalized:
            return vector

        tokens = self._tokens(normalized)
        for token in tokens:
            digest = hashlib.sha1(token.encode("utf-8", errors="ignore")).digest()
            idx = int.from_bytes(digest[:4], "big") % self.dimensions
            sign = 1.0 if digest[4] % 2 == 0 else -1.0
            vector[idx] += sign
        return self._normalize(vector)

    def _tokens(self, text: str) -> List[str]:
        chars = [c for c in text if not c.isspace()]
        tokens = chars[:]
        tokens.extend("".join(chars[i:i + 2]) for i in range(max(0, len(chars) - 1)))
        tokens.extend("".join(chars[i:i + 3]) for i in range(max(0, len(chars) - 2)))
        return [t for t in tokens if t]

    def _normalize(self, vector: List[float]) -> List[float]:
        norm = math.sqrt(sum(x * x for x in vector))
        if norm <= 0:
            return vector
        return [x / norm for x in vector]
