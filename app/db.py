"""SQLite: documenti, paragrafi, segnalibri, impostazioni e punto di lettura."""
from __future__ import annotations

import json
import os
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

DATA_DIR = Path(os.environ.get("LETTORE_HOME") or (Path.home() / ".lettore-vocale"))
DB_PATH = DATA_DIR / "library.db"

DEFAULT_VOICE = "it-IT-GiuseppeMultilingualNeural"

DEFAULT_SETTINGS: Dict[str, Any] = {
    "voice": DEFAULT_VOICE,
    "speed": 1.0,
    "base_rate": "+0%",
    "theme": "light",
    "font_size": 20,
    "font_family": "serif",
    "clean_text": True,
    "replace_urls": True,
    "auto_scroll": True,
    "storage_limit_mb": 300,
    "pronunciations": [["art.", "articolo"], ["es.", "esempio"]],
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT    NOT NULL,
    kind        TEXT    NOT NULL,
    total       INTEGER NOT NULL,
    chars       INTEGER NOT NULL,
    position    INTEGER NOT NULL DEFAULT 0,
    toc         TEXT    NOT NULL DEFAULT '[]',
    created_at  REAL    NOT NULL,
    opened_at   REAL
);
CREATE TABLE IF NOT EXISTS paragraphs (
    doc_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    idx      INTEGER NOT NULL,
    text     TEXT    NOT NULL,
    page     INTEGER,
    heading  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (doc_id, idx)
);
CREATE TABLE IF NOT EXISTS bookmarks (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id      INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    idx         INTEGER NOT NULL,
    label       TEXT    NOT NULL,
    created_at  REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS bookmarks_doc ON bookmarks(doc_id);
CREATE TABLE IF NOT EXISTS settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);
"""


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    con = sqlite3.connect(str(DB_PATH), timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    try:
        yield con
        con.commit()
    finally:
        con.close()


def init() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with connect() as con:
        con.execute("PRAGMA journal_mode = WAL")
        con.executescript(SCHEMA)


# ---------------------------------------------------------------- impostazioni

def get_settings() -> Dict[str, Any]:
    out = dict(DEFAULT_SETTINGS)
    with connect() as con:
        for row in con.execute("SELECT key, value FROM settings"):
            if row["key"] in out:
                out[row["key"]] = json.loads(row["value"])
    return out


def update_settings(patch: Dict[str, Any]) -> Dict[str, Any]:
    with connect() as con:
        con.executemany(
            "INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)",
            [(k, json.dumps(v)) for k, v in patch.items() if k in DEFAULT_SETTINGS],
        )
    return get_settings()


# ------------------------------------------------------------------- documenti

def add_document(title: str, kind: str, paragraphs: List[Dict[str, Any]], toc: List[Dict[str, Any]]) -> int:
    chars = sum(len(p["text"]) for p in paragraphs)
    with connect() as con:
        cur = con.execute(
            "INSERT INTO documents(title, kind, total, chars, toc, created_at) VALUES(?, ?, ?, ?, ?, ?)",
            (title, kind, len(paragraphs), chars, json.dumps(toc), time.time()),
        )
        doc_id = int(cur.lastrowid)
        con.executemany(
            "INSERT INTO paragraphs(doc_id, idx, text, page, heading) VALUES(?, ?, ?, ?, ?)",
            [(doc_id, i, p["text"], p.get("page"), int(bool(p.get("heading")))) for i, p in enumerate(paragraphs)],
        )
    return doc_id


def _doc_row(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "id": row["id"],
        "title": row["title"],
        "kind": row["kind"],
        "total": row["total"],
        "chars": row["chars"],
        "position": row["position"],
        "created_at": row["created_at"],
        "opened_at": row["opened_at"],
    }


def list_documents() -> List[Dict[str, Any]]:
    with connect() as con:
        rows = con.execute(
            "SELECT * FROM documents ORDER BY COALESCE(opened_at, created_at) DESC"
        ).fetchall()
    return [_doc_row(r) for r in rows]


def get_document(doc_id: int) -> Optional[Dict[str, Any]]:
    with connect() as con:
        row = con.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
        if row is None:
            return None
        paras = con.execute(
            "SELECT text, page, heading FROM paragraphs WHERE doc_id = ? ORDER BY idx", (doc_id,)
        ).fetchall()
        marks = con.execute(
            "SELECT id, idx, label FROM bookmarks WHERE doc_id = ? ORDER BY idx, id", (doc_id,)
        ).fetchall()
    doc = _doc_row(row)
    doc["toc"] = json.loads(row["toc"])
    doc["paragraphs"] = [{"t": p["text"], "p": p["page"], "h": bool(p["heading"])} for p in paras]
    doc["bookmarks"] = [dict(m) for m in marks]
    return doc


def get_texts(doc_id: int, start: int = 0, stop: Optional[int] = None) -> List[str]:
    """Testi dei paragrafi [start, stop) di un documento."""
    stop = stop if stop is not None else 1 << 30
    with connect() as con:
        rows = con.execute(
            "SELECT text FROM paragraphs WHERE doc_id = ? AND idx >= ? AND idx < ? ORDER BY idx",
            (doc_id, start, stop),
        ).fetchall()
    return [r["text"] for r in rows]


def get_title(doc_id: int) -> Optional[str]:
    with connect() as con:
        row = con.execute("SELECT title FROM documents WHERE id = ?", (doc_id,)).fetchone()
    return row["title"] if row else None


def delete_document(doc_id: int) -> bool:
    with connect() as con:
        return con.execute("DELETE FROM documents WHERE id = ?", (doc_id,)).rowcount > 0


def set_position(doc_id: int, position: int) -> bool:
    with connect() as con:
        cur = con.execute(
            "UPDATE documents SET position = MAX(0, MIN(?, total)), opened_at = ? WHERE id = ?",
            (position, time.time(), doc_id),
        )
        return cur.rowcount > 0


# ------------------------------------------------------------------ segnalibri

def add_bookmark(doc_id: int, idx: int, label: str) -> Dict[str, Any]:
    with connect() as con:
        cur = con.execute(
            "INSERT INTO bookmarks(doc_id, idx, label, created_at) VALUES(?, ?, ?, ?)",
            (doc_id, idx, label, time.time()),
        )
        return {"id": int(cur.lastrowid), "idx": idx, "label": label}


def delete_bookmark(bookmark_id: int) -> bool:
    with connect() as con:
        return con.execute("DELETE FROM bookmarks WHERE id = ?", (bookmark_id,)).rowcount > 0
