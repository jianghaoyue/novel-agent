import hashlib
import json
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from core.qmd.engine import Document


SETTING_DIR = "作品设定"
CHAPTER_DIR = "章节正文"
CHARACTER_DIR = "角色档案"


class NovelQMDIndexer:
    """Build QMD documents from a novel project using summary-first chunking."""

    def __init__(self, novel_path: str):
        self.root = Path(novel_path).expanduser().resolve()

    def build_documents(self) -> List[Document]:
        docs: List[Document] = []
        docs.extend(self._chapter_documents())
        docs.extend(self._summary_documents())
        docs.extend(self._story_graph_documents())
        docs.extend(self._hook_documents())
        docs.extend(self._character_documents())
        docs.extend(self._continuity_documents())
        return docs

    def _chapter_documents(self) -> List[Document]:
        chapter_dir = self.root / CHAPTER_DIR
        docs: List[Document] = []
        for path in sorted(chapter_dir.glob("*")):
            if not path.is_file() or path.suffix.lower() not in {".md", ".txt"}:
                continue
            chapter = self._chapter_number(path.name)
            for idx, chunk in enumerate(self._split_text(path.read_text(encoding="utf-8", errors="ignore"))):
                docs.append(self._doc(
                    f"chapter:{chapter or path.stem}:{idx}",
                    chunk,
                    0,
                    {
                        "kind": "chapter",
                        "path": str(path),
                        "chapter": chapter,
                        "chunk_index": idx,
                        "title": path.name,
                    },
                ))
        return docs

    def _summary_documents(self) -> List[Document]:
        setting_dir = self.root / SETTING_DIR
        docs: List[Document] = []
        summary_dir = setting_dir / "summaries"
        if summary_dir.exists():
            for path in sorted(summary_dir.glob("*")):
                if path.is_file() and path.suffix.lower() in {".md", ".txt", ".json"}:
                    docs.extend(self._file_chunks(path, "summary", 0))
        for name in ("前文总结.md", "timeline_summary.json"):
            docs.extend(self._file_chunks(setting_dir / name, "summary", 0))
        return docs

    def _story_graph_documents(self) -> List[Document]:
        setting_dir = self.root / SETTING_DIR
        docs: List[Document] = []
        for name in ("大纲图.md", "情节图谱.md"):
            path = setting_dir / name
            if path.exists():
                docs.extend(self._markdown_blocks(path, "story_graph", 1))
        return docs

    def _hook_documents(self) -> List[Document]:
        setting_dir = self.root / SETTING_DIR
        docs: List[Document] = []
        docs.extend(self._markdown_blocks(setting_dir / "伏笔.md", "hook", 1))
        active_hooks = self._read_json(setting_dir / "active_hooks.json", {})
        hooks = active_hooks.get("active_hooks") if isinstance(active_hooks, dict) else None
        if isinstance(hooks, list):
            for index, hook in enumerate(hooks):
                docs.append(self._doc(
                    f"hook:active:{index}:{self._hash(hook)}",
                    self._stringify(hook),
                    1,
                    {"kind": "hook", "path": str(setting_dir / "active_hooks.json"), "chunk_index": index},
                ))
        return docs

    def _character_documents(self) -> List[Document]:
        character_dir = self.root / CHARACTER_DIR
        docs: List[Document] = []
        for path in sorted(character_dir.glob("*.json")):
            data = self._read_json(path, {})
            name = str(data.get("name") or path.stem) if isinstance(data, dict) else path.stem
            blocks = self._character_blocks(name, data)
            for key, content in blocks:
                docs.append(self._doc(
                    f"character:{name}:{key}",
                    content,
                    0,
                    {"kind": "character", "path": str(path), "character": name, "section": key},
                ))
        return docs

    def _continuity_documents(self) -> List[Document]:
        setting_dir = self.root / SETTING_DIR
        docs: List[Document] = []
        for name in (
            "continuity_timeline.json",
            "continuity_locations.json",
            "continuity_rules.json",
            "scene_state.json",
        ):
            docs.extend(self._file_chunks(setting_dir / name, "continuity", 0))
        return docs

    def _file_chunks(self, path: Path, kind: str, permission_level: int) -> List[Document]:
        if not path.exists() or not path.is_file():
            return []
        text = path.read_text(encoding="utf-8", errors="ignore")
        if path.suffix.lower() == ".json":
            text = self._stringify(self._read_json(path, text))
        chunks = self._split_text(text)
        return [
            self._doc(
                f"{kind}:{path.stem}:{idx}:{self._hash(chunk)}",
                chunk,
                permission_level,
                {"kind": kind, "path": str(path), "title": path.name, "chunk_index": idx},
            )
            for idx, chunk in enumerate(chunks)
        ]

    def _markdown_blocks(self, path: Path, kind: str, permission_level: int) -> List[Document]:
        if not path.exists() or not path.is_file():
            return []
        text = path.read_text(encoding="utf-8", errors="ignore")
        blocks = [b.strip() for b in re.split(r"\n(?=#{1,6}\s+)|\n(?=-\s+)", text) if b.strip()]
        if not blocks:
            blocks = self._split_text(text)
        docs = []
        for idx, block in enumerate(blocks):
            for sub_idx, chunk in enumerate(self._split_text(block)):
                docs.append(self._doc(
                    f"{kind}:{path.stem}:{idx}:{sub_idx}:{self._hash(chunk)}",
                    chunk,
                    permission_level,
                    {"kind": kind, "path": str(path), "title": path.name, "block_index": idx, "chunk_index": sub_idx},
                ))
        return docs

    def _character_blocks(self, name: str, data: Any) -> List[tuple[str, str]]:
        if not isinstance(data, dict):
            return [("raw", str(data))]
        sections = {
            "identity": ["name", "aliases", "role", "identity", "background", "身份", "背景"],
            "motivation": ["goal", "desire", "fear", "bottom_line", "motivation", "欲望", "恐惧", "底线"],
            "relationships": ["relationships", "relations", "关系", "关系网"],
            "recent_state": ["recent", "recent_memory", "state", "arc", "近期变化", "状态"],
            "voice": ["voice", "dialogue", "speech", "语言习惯", "口癖"],
        }
        used = set()
        blocks: List[tuple[str, str]] = []
        for section, keys in sections.items():
            picked: Dict[str, Any] = {}
            for key in keys:
                if key in data:
                    picked[key] = data[key]
                    used.add(key)
            if picked:
                blocks.append((section, f"角色：{name}\n模块：{section}\n{self._stringify(picked)}"))
        rest = {k: v for k, v in data.items() if k not in used}
        if rest or not blocks:
            blocks.append(("profile", f"角色：{name}\n完整补充\n{self._stringify(rest or data)}"))
        return blocks

    def _split_text(self, text: str, max_chars: int = 900, overlap: int = 120) -> List[str]:
        clean = str(text or "").strip()
        if not clean:
            return []
        paragraphs = [p.strip() for p in re.split(r"\n\s*\n", clean) if p.strip()]
        chunks: List[str] = []
        current = ""
        for para in paragraphs or [clean]:
            if len(current) + len(para) + 2 <= max_chars:
                current = (current + "\n\n" + para).strip()
                continue
            if current:
                chunks.append(current)
            if len(para) <= max_chars:
                current = para
            else:
                current = ""
                step = max(1, max_chars - overlap)
                for start in range(0, len(para), step):
                    chunk = para[start:start + max_chars].strip()
                    if chunk:
                        chunks.append(chunk)
        if current:
            chunks.append(current)
        return chunks

    def _doc(self, doc_id: str, content: str, permission_level: int, metadata: Dict[str, Any]) -> Document:
        return Document(
            id=doc_id,
            content=str(content or "").strip(),
            permission_level=permission_level,
            metadata=metadata,
        )

    def _read_json(self, path: Path, fallback: Any) -> Any:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return fallback

    def _stringify(self, value: Any) -> str:
        if isinstance(value, str):
            return value
        return json.dumps(value, ensure_ascii=False, indent=2)

    def _hash(self, value: Any) -> str:
        return hashlib.sha1(self._stringify(value).encode("utf-8", errors="ignore")).hexdigest()[:10]

    def _chapter_number(self, name: str) -> Optional[int]:
        match = re.search(r"(\d+)", name)
        return int(match.group(1)) if match else None
