import json
import shutil
import subprocess
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from core.qmd.engine import Document


class HammercuiQMDAdapter:
    """Adapter for hammercui/qmd-python-cuda with a no-hard-dependency fallback path.

    The real QMD project is an external HTTP/CLI engine. This adapter prepares a
    project collection that QMD can index, then tries HTTP or CLI search. Callers
    should fall back to the local lite retriever when this returns no results.
    """

    DEFAULT_SERVER_URL = "http://127.0.0.1:18765"
    COLLECTION_VERSION = 1

    def __init__(self, config: Optional[Dict[str, Any]] = None, config_path: str = "config.json"):
        self.config = config if config is not None else self._load_config(config_path)
        self.backend = str(self.config.get("backend") or "lite").lower()
        self.mode = str(self.config.get("mode") or "http").lower()
        self.server_url = str(self.config.get("server_url") or self.DEFAULT_SERVER_URL).rstrip("/")
        self.timeout = float(self.config.get("timeout_seconds") or self.config.get("timeout") or 4)
        self.cli = str(self.config.get("cli") or "qmd")
        self.auto_index = bool(self.config.get("auto_index", False))
        self.endpoint_order = self.config.get("endpoint_order") or ["/vsearch", "/search", "/query"]
        self.last_error: Optional[str] = None
        self.last_collection_path: Optional[str] = None
        self._last_path_lookup: Dict[str, Document] = {}

    @classmethod
    def _load_config(cls, config_path: str) -> Dict[str, Any]:
        try:
            path = Path(config_path)
            if path.exists():
                data = json.loads(path.read_text(encoding="utf-8"))
                return data.get("qmd") or {}
        except Exception:
            pass
        return {}

    @property
    def enabled(self) -> bool:
        return self.backend in {"hammercui", "qmd", "auto"}

    def search(
        self,
        novel_path: str,
        documents: List[Document],
        query: str,
        top_k: int,
        permission_level: int,
        fingerprint: Optional[Dict[str, Any]] = None,
    ) -> Optional[List[Document]]:
        if not self.enabled:
            self.last_error = "hammercui backend is disabled"
            return None
        if not documents:
            self.last_error = "no documents to search"
            return None

        collection_dir, doc_lookup = self.prepare_collection(novel_path, documents, fingerprint)
        self.last_collection_path = str(collection_dir)

        if self.mode in {"http", "server", "auto"}:
            results = self._http_search(collection_dir, doc_lookup, query, top_k, permission_level)
            if results:
                return results
            if self.mode != "auto":
                return None

        if self.mode in {"cli", "command", "auto"}:
            return self._cli_search(collection_dir, doc_lookup, query, top_k, permission_level)

        self.last_error = f"unsupported hammercui qmd mode: {self.mode}"
        return None

    def prepare_collection(
        self,
        novel_path: str,
        documents: List[Document],
        fingerprint: Optional[Dict[str, Any]] = None,
    ) -> Tuple[Path, Dict[str, Document]]:
        root = Path(novel_path).expanduser().resolve()
        qmd_dir = root / ".novel-agent" / "qmd"
        collection_dir = qmd_dir / "hammercui_collection"
        docs_dir = collection_dir / "docs"
        meta_path = collection_dir / "novel_agent_manifest.json"

        expected = {
            "version": self.COLLECTION_VERSION,
            "fingerprint": fingerprint or {},
            "doc_ids": [doc.id for doc in documents],
        }
        current = self._read_json(meta_path, {})
        doc_lookup = {doc.id: doc for doc in documents}
        path_lookup: Dict[str, Document] = {}

        if current != expected:
            docs_dir.mkdir(parents=True, exist_ok=True)
            for old_file in docs_dir.glob("*.md"):
                old_file.unlink()
            manifest_rows = []
            for index, doc in enumerate(documents):
                safe_id = self._safe_doc_id(doc.id)
                file_path = docs_dir / f"{index:05d}_{safe_id}.md"
                metadata = dict(doc.metadata)
                metadata.update({
                    "novel_agent_doc_id": doc.id,
                    "permission_level": doc.permission_level,
                })
                file_path.write_text(self._format_qmd_document(doc, metadata), encoding="utf-8")
                path_lookup[str(file_path.resolve())] = doc
                manifest_rows.append({
                    "id": doc.id,
                    "file": str(file_path),
                    "permission_level": doc.permission_level,
                    "metadata": metadata,
                })
            collection_dir.mkdir(parents=True, exist_ok=True)
            (collection_dir / "documents.jsonl").write_text(
                "\n".join(json.dumps(row, ensure_ascii=False) for row in manifest_rows),
                encoding="utf-8",
            )
            meta_path.write_text(json.dumps(expected, ensure_ascii=False, indent=2), encoding="utf-8")
        else:
            docs_dir.mkdir(parents=True, exist_ok=True)
            for row in self._read_jsonl(collection_dir / "documents.jsonl"):
                doc = doc_lookup.get(str(row.get("id") or ""))
                file_path = row.get("file")
                if doc and file_path:
                    path_lookup[str(Path(str(file_path)).expanduser().resolve())] = doc

        self._last_path_lookup = path_lookup

        if self.auto_index:
            self._run_optional_index(collection_dir)

        return collection_dir, doc_lookup

    def _format_qmd_document(self, doc: Document, metadata: Dict[str, Any]) -> str:
        header = json.dumps(metadata, ensure_ascii=False, indent=2)
        title = metadata.get("title") or metadata.get("kind") or doc.id
        return (
            f"# {title}\n\n"
            "<!-- novel-agent-qmd-metadata\n"
            f"{header}\n"
            "-->\n\n"
            f"{doc.content.strip()}\n"
        )

    def _http_search(
        self,
        collection_dir: Path,
        doc_lookup: Dict[str, Document],
        query: str,
        top_k: int,
        permission_level: int,
    ) -> Optional[List[Document]]:
        payload = {
            "query": query,
            "path": str(collection_dir),
            "collection": str(collection_dir),
            "collection_path": str(collection_dir),
            "top_k": max(top_k * 3, top_k),
            "limit": max(top_k * 3, top_k),
        }
        last_error = None
        for endpoint in self.endpoint_order:
            try:
                response = self._post_json(endpoint, payload)
                results = self.parse_results(response, doc_lookup, permission_level, top_k)
                if results:
                    self.last_error = None
                    return results
            except Exception as exc:
                last_error = f"{endpoint}: {exc}"
        self.last_error = last_error or "hammercui qmd http search returned no results"
        return None

    def _post_json(self, endpoint: str, payload: Dict[str, Any]) -> Any:
        url = f"{self.server_url}{endpoint if endpoint.startswith('/') else '/' + endpoint}"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            url,
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                body = response.read().decode("utf-8", errors="ignore")
                return json.loads(body) if body else {}
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="ignore")
            raise RuntimeError(f"HTTP {exc.code}: {body[:300]}") from exc

    def _cli_search(
        self,
        collection_dir: Path,
        doc_lookup: Dict[str, Document],
        query: str,
        top_k: int,
        permission_level: int,
    ) -> Optional[List[Document]]:
        if not shutil.which(self.cli):
            self.last_error = f"qmd cli not found: {self.cli}"
            return None

        args = self._format_cli_args(
            self.config.get("cli_search_args"),
            default=[self.cli, "search", str(collection_dir), query, "--top-k", str(max(top_k * 3, top_k))],
            collection_dir=collection_dir,
            query=query,
            top_k=max(top_k * 3, top_k),
        )
        try:
            completed = subprocess.run(
                args,
                cwd=str(collection_dir),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="ignore",
                timeout=self.timeout,
                check=False,
            )
        except Exception as exc:
            self.last_error = f"qmd cli search failed: {exc}"
            return None

        if completed.returncode != 0:
            self.last_error = completed.stderr.strip()[:500] or f"qmd cli exited {completed.returncode}"
            return None

        try:
            response = json.loads(completed.stdout)
        except Exception:
            response = {"results": self._parse_text_lines(completed.stdout)}
        return self.parse_results(response, doc_lookup, permission_level, top_k)

    def _run_optional_index(self, collection_dir: Path) -> None:
        if not shutil.which(self.cli):
            self.last_error = f"qmd cli not found for auto_index: {self.cli}"
            return
        for key in ("cli_index_args", "cli_embed_args"):
            template = self.config.get(key)
            if not template:
                continue
            args = self._format_cli_args(template, default=[], collection_dir=collection_dir, query="", top_k=0)
            if not args:
                continue
            completed = subprocess.run(
                args,
                cwd=str(collection_dir),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="ignore",
                timeout=self.timeout,
                check=False,
            )
            if completed.returncode != 0:
                self.last_error = completed.stderr.strip()[:500] or f"{key} exited {completed.returncode}"
                return

    def _format_cli_args(
        self,
        template: Any,
        default: List[str],
        collection_dir: Path,
        query: str,
        top_k: int,
    ) -> List[str]:
        values = {
            "cli": self.cli,
            "collection": str(collection_dir),
            "collection_dir": str(collection_dir),
            "query": query,
            "top_k": str(top_k),
        }
        if not template:
            return default
        if isinstance(template, str):
            return [part.format(**values) for part in template.split()]
        if isinstance(template, list):
            return [str(part).format(**values) for part in template]
        return default

    def parse_results(
        self,
        response: Any,
        doc_lookup: Dict[str, Document],
        permission_level: int,
        top_k: int,
    ) -> List[Document]:
        items = self._result_items(response)
        parsed: List[Document] = []
        for item in items:
            doc_id = self._item_doc_id(item)
            base_doc = doc_lookup.get(doc_id) if doc_id else self._item_doc_by_path(item)
            metadata = dict(base_doc.metadata) if base_doc else {}
            item_metadata = self._item_metadata(item)
            metadata.update(item_metadata)
            if base_doc:
                metadata.setdefault("novel_agent_doc_id", base_doc.id)
            score = self._item_score(item)
            if score is not None:
                metadata["hammercui_qmd_score"] = score

            level = self._item_permission(item, base_doc)
            if level > permission_level:
                continue

            content = self._item_content(item)
            if base_doc and not content:
                content = base_doc.content
            if not content:
                continue

            parsed.append(Document(
                id=doc_id or (base_doc.id if base_doc else None) or metadata.get("path") or f"hammercui:{len(parsed)}",
                content=content,
                permission_level=level,
                metadata=metadata,
            ))
            if len(parsed) >= top_k:
                break
        return parsed

    def _result_items(self, response: Any) -> List[Any]:
        if isinstance(response, list):
            return response
        if not isinstance(response, dict):
            return []
        for key in ("results", "items", "documents", "matches", "data"):
            value = response.get(key)
            if isinstance(value, list):
                return value
        if isinstance(response.get("result"), list):
            return response["result"]
        return []

    def _item_metadata(self, item: Any) -> Dict[str, Any]:
        if not isinstance(item, dict):
            return {}
        metadata = item.get("metadata") or item.get("meta") or {}
        return dict(metadata) if isinstance(metadata, dict) else {}

    def _item_doc_id(self, item: Any) -> Optional[str]:
        if isinstance(item, str):
            return None
        if not isinstance(item, dict):
            return None
        metadata = self._item_metadata(item)
        for source in (metadata, item):
            for key in ("novel_agent_doc_id", "doc_id", "document_id", "id"):
                value = source.get(key)
                if value:
                    return str(value)
        path = item.get("path") or item.get("file")
        if path:
            stem = Path(str(path)).stem
            if "_" in stem:
                return stem.split("_", 1)[1]
        return None

    def _item_doc_by_path(self, item: Any) -> Optional[Document]:
        if not isinstance(item, dict):
            return None
        path = item.get("path") or item.get("file") or item.get("source")
        if not path:
            return None
        try:
            resolved = str(Path(str(path)).expanduser().resolve())
        except Exception:
            resolved = str(path)
        return self._last_path_lookup.get(resolved)

    def _item_content(self, item: Any) -> str:
        if isinstance(item, str):
            return item.strip()
        if not isinstance(item, dict):
            return ""
        for key in ("content", "text", "snippet", "chunk", "body", "document"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return ""

    def _item_permission(self, item: Any, base_doc: Optional[Document]) -> int:
        if base_doc:
            return int(base_doc.permission_level)
        metadata = self._item_metadata(item)
        for source in (metadata, item if isinstance(item, dict) else {}):
            value = source.get("permission_level")
            if value is not None:
                try:
                    return int(value)
                except Exception:
                    return 0
        return 0

    def _item_score(self, item: Any) -> Optional[float]:
        if not isinstance(item, dict):
            return None
        for key in ("score", "similarity", "distance", "rank_score"):
            value = item.get(key)
            if value is not None:
                try:
                    return float(value)
                except Exception:
                    return None
        return None

    def _parse_text_lines(self, text: str) -> List[Dict[str, str]]:
        rows = []
        for line in text.splitlines():
            line = line.strip()
            if line:
                rows.append({"content": line})
        return rows

    def _read_json(self, path: Path, fallback: Any) -> Any:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return fallback

    def _read_jsonl(self, path: Path) -> List[Dict[str, Any]]:
        rows: List[Dict[str, Any]] = []
        try:
            for line in path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line:
                    continue
                item = json.loads(line)
                if isinstance(item, dict):
                    rows.append(item)
        except Exception:
            return []
        return rows

    def _safe_doc_id(self, doc_id: str) -> str:
        safe = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in str(doc_id))
        return safe[:120] or "doc"
