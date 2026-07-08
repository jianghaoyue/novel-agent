import sqlite3
import json
from typing import List, Dict, Any, Optional

class MemoryDB:
    """
    SQLite-based Memory Management Layer.
    Handles tracking of timeline events and suspense hooks (伏笔).
    """
    def __init__(self, db_path: str = ":memory:"):
        self.db_path = db_path
        self._init_db()

    def _init_db(self):
        self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
        cursor = self.conn.cursor()
        
        # Timeline Table
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS timeline (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chapter INTEGER,
                event_time TEXT,
                event_desc TEXT,
                characters TEXT,
                impact TEXT
            )
        ''')
        
        # Suspense Table
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS suspense (
                id TEXT PRIMARY KEY,
                hook_type TEXT,
                chapter_created INTEGER,
                status TEXT,
                content TEXT,
                related_events TEXT
            )
        ''')
        self.conn.commit()

    # --- Timeline Methods ---
    def add_timeline_event(self, chapter: int, event_time: str, event_desc: str, characters: List[str], impact: str):
        cursor = self.conn.cursor()
        cursor.execute('''
            INSERT INTO timeline (chapter, event_time, event_desc, characters, impact)
            VALUES (?, ?, ?, ?, ?)
        ''', (chapter, event_time, event_desc, json.dumps(characters), impact))
        self.conn.commit()
        
    def get_timeline(self) -> List[Dict[str, Any]]:
        cursor = self.conn.cursor()
        cursor.execute('SELECT chapter, event_time, event_desc, characters, impact FROM timeline ORDER BY chapter, id')
        rows = cursor.fetchall()
        return [{"chapter": r[0], "time": r[1], "event": r[2], "characters": json.loads(r[3]), "impact": r[4]} for r in rows]

    # --- Suspense Methods ---
    def add_suspense(self, hook_id: str, hook_type: str, chapter: int, content: str):
        cursor = self.conn.cursor()
        cursor.execute('''
            INSERT OR REPLACE INTO suspense (id, hook_type, chapter_created, status, content, related_events)
            VALUES (?, ?, ?, ?, ?, ?)
        ''', (hook_id, hook_type, chapter, "unresolved", content, json.dumps([])))
        self.conn.commit()
        
    def get_active_suspense(self) -> List[Dict[str, Any]]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT id, hook_type, chapter_created, content FROM suspense WHERE status != 'resolved'")
        rows = cursor.fetchall()
        return [{"id": r[0], "type": r[1], "chapter": r[2], "content": r[3]} for r in rows]
        
    def resolve_suspense(self, hook_id: str, chapter: int):
        cursor = self.conn.cursor()
        cursor.execute("UPDATE suspense SET status = 'resolved' WHERE id = ?", (hook_id,))
        self.conn.commit()

    def close(self):
        self.conn.close()
