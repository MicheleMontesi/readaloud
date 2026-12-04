"""Sintesi vocale con edge-tts: cache su disco, precaricamento, riprova automatica, unione MP3."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import random
import re
import shutil
import uuid
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence

import aiohttp
import edge_tts

from .db import DATA_DIR, DEFAULT_VOICE

CACHE_DIR = DATA_DIR / "audio"
EXPORT_DIR = DATA_DIR / "export"

VOICES = [
    {"id": DEFAULT_VOICE, "name": "Giuseppe", "desc": "Italiano, naturale (consigliata)", "lang": "it"},
    {"id": "it-IT-IsabellaNeural", "name": "Isabella", "desc": "Italiano, femminile calda", "lang": "it"},
    {"id": "it-IT-DiegoNeural", "name": "Diego", "desc": "Italiano, maschile formale", "lang": "it"},
    {"id": "it-IT-ElsaNeural", "name": "Elsa", "desc": "Italiano, femminile neutra", "lang": "it"},
    {"id": "en-US-AndrewMultilingualNeural", "name": "Andrew", "desc": "Inglese, maschile naturale", "lang": "en"},
    {"id": "en-US-AvaMultilingualNeural", "name": "Ava", "desc": "Inglese, femminile naturale", "lang": "en"},
]
VOICE_IDS = {v["id"] for v in VOICES}
BASE_RATES = {"-10%", "+0%", "+10%", "+25%"}

PREFETCH_AHEAD = 3
EXPORT_WORKERS = 3
ATTEMPTS = 4

OFFLINE_MESSAGE = (
    "Sembra che manchi la connessione a internet. La voce ha bisogno di internet per leggere: "
    "controlla il Wi-Fi e riprova."
)
SERVICE_MESSAGE = "Il servizio della voce in questo momento non risponde. Riprova tra qualche istante."


class TTSError(Exception):
    """Errore con un messaggio già pronto per l'utente."""


# ------------------------------------------------------------- testo da leggere

def speakable(text: str, pronunciations: Sequence[Sequence[str]] = ()) -> str:
    """Testo che la voce legge davvero: pause dopo titoli/voci di elenco e pronunce personalizzate."""
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    text = " ".join(line if line[-1] in ".!?…:;,»”\"'" else line + "." for line in lines)
    for pair in pronunciations:
        if len(pair) != 2:
            continue
        src, dst = str(pair[0]).strip(), str(pair[1])
        if src:
            text = re.sub(r"(?<!\w)" + re.escape(src) + r"(?!\w)", lambda _m: dst, text, flags=re.I)
    return text


def cache_path(text: str, voice: str, rate: str, doc_id: Optional[int] = None) -> Path:
    digest = hashlib.sha256(f"{voice}|{rate}|{text}".encode("utf-8")).hexdigest()[:40]
    folder = CACHE_DIR / (f"doc-{doc_id}" if doc_id is not None else "samples")
    return folder / f"{digest}.mp3"


# ------------------------------------------------------------------- sintesi

_locks: Dict[str, asyncio.Lock] = {}
_prefetch_sem: Optional[asyncio.Semaphore] = None
_prefetch_round = 0


async def _generate(text: str, voice: str, rate: str, path: Path) -> None:
    """Scarica audio e tempi delle parole da edge-tts riprovando con attese crescenti."""
    tmp = path.with_suffix(".part")
    jtmp = path.with_suffix(".jpart")
    offline = False
    for attempt in range(ATTEMPTS):
        try:
            timings: List[List[Any]] = []
            comm = edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
            with open(tmp, "wb") as f:
                async for chunk in comm.stream():
                    kind = chunk.get("type")
                    if kind == "audio":
                        f.write(chunk["data"])
                    elif kind == "WordBoundary":
                        timings.append([
                            round(chunk["offset"] / 10_000),
                            round(chunk["duration"] / 10_000),
                            chunk["text"],
                        ])
            if tmp.stat().st_size == 0:
                raise ValueError("audio vuoto")
            jtmp.write_text(json.dumps(timings, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            os.replace(jtmp, path.with_suffix(".json"))
            os.replace(tmp, path)
            return
        except (aiohttp.ClientConnectionError, OSError, asyncio.TimeoutError):
            offline = True
        except Exception:
            offline = False
        if attempt < ATTEMPTS - 1:
            await asyncio.sleep(0.75 * 2 ** attempt + random.uniform(0, 0.3))
    for p in (tmp, jtmp):
        try:
            p.unlink()
        except OSError:
            pass
    raise TTSError(OFFLINE_MESSAGE if offline else SERVICE_MESSAGE)


def load_timings(mp3_path: Path) -> List[List[Any]]:
    jp = mp3_path.with_suffix(".json")
    if not jp.exists():
        return []
    try:
        return json.loads(jp.read_text(encoding="utf-8"))
    except Exception:
        return []


async def synthesize(text: str, voice: str, rate: str = "+0%", doc_id: Optional[int] = None) -> Path:
    """Restituisce il file MP3 del testo, generandolo solo se non è già su disco (con i suoi tempi)."""
    path = cache_path(text, voice, rate, doc_id=doc_id)
    if path.exists() and path.with_suffix(".json").exists():
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_key = f"{path.parent.name}/{path.name}"
    lock = _locks.setdefault(lock_key, asyncio.Lock())
    async with lock:  # evita di generare due volte lo stesso blocco (lettura + precaricamento)
        if not (path.exists() and path.with_suffix(".json").exists()):
            await _generate(text, voice, rate, path)
    _locks.pop(lock_key, None)
    return path


async def prefetch(texts: Iterable[str], voice: str, rate: str, doc_id: Optional[int] = None) -> None:
    """Prepara in sottofondo i prossimi blocchi, uno alla volta; un nuovo giro annulla i precedenti."""
    global _prefetch_sem, _prefetch_round
    if _prefetch_sem is None:
        _prefetch_sem = asyncio.Semaphore(1)
    _prefetch_round += 1
    my_round = _prefetch_round
    for text in texts:
        async with _prefetch_sem:
            if my_round != _prefetch_round:
                return  # l'utente è saltato altrove
            try:
                await synthesize(text, voice, rate, doc_id=doc_id)
            except TTSError:
                return  # l'errore verrà mostrato quando quel blocco servirà davvero


# --------------------------------------------------------------------- MP3

def strip_tags(data: bytes) -> bytes:
    """Toglie tag ID3v2 iniziale e ID3v1 finale, lasciando solo i fotogrammi audio."""
    if data[:3] == b"ID3" and len(data) >= 10:
        size = (data[6] & 0x7F) << 21 | (data[7] & 0x7F) << 14 | (data[8] & 0x7F) << 7 | (data[9] & 0x7F)
        size += 10 + (10 if data[5] & 0x10 else 0)
        data = data[size:]
    if len(data) >= 128 and data[-128:-125] == b"TAG":
        data = data[:-128]
    return data


def merge_mp3(paths: Sequence[Path], out: Path) -> None:
    """Concatena MP3 con lo stesso formato (edge-tts produce sempre 24 kHz mono 48 kbit/s)."""
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".part")
    with open(tmp, "wb") as f:
        for p in paths:
            f.write(strip_tags(p.read_bytes()))
    os.replace(tmp, out)


# --------------------------------------------------------------- esportazione

class ExportJob:
    def __init__(self, doc_id: int, title: str, total: int) -> None:
        self.id = uuid.uuid4().hex
        self.doc_id = doc_id
        self.title = title
        self.total = total
        self.done = 0
        self.state = "running"  # running | done | error | cancelled
        self.error = ""
        self.path: Optional[Path] = None
        self.task: Optional[asyncio.Task] = None

    def public(self) -> Dict[str, object]:
        return {"id": self.id, "doc_id": self.doc_id, "total": self.total, "done": self.done,
                "state": self.state, "error": self.error}


jobs: Dict[str, ExportJob] = {}


async def run_export(job: ExportJob, texts: List[str], voice: str, rate: str) -> None:
    paths: List[Optional[Path]] = [None] * len(texts)
    order = iter(range(len(texts)))  # condiviso tra i lavoratori

    async def worker() -> None:
        for i in order:
            paths[i] = await synthesize(texts[i], voice, rate, doc_id=job.doc_id)
            job.done += 1

    workers = [asyncio.ensure_future(worker()) for _ in range(EXPORT_WORKERS)]
    try:
        await asyncio.gather(*workers)
        job.path = EXPORT_DIR / f"documento-{job.doc_id}.mp3"
        await asyncio.get_running_loop().run_in_executor(None, merge_mp3, paths, job.path)
        job.state = "done"
    except asyncio.CancelledError:
        job.state = "cancelled"
        for w in workers:
            w.cancel()
    except TTSError as e:
        job.state, job.error = "error", str(e)
        for w in workers:
            w.cancel()
    except Exception:
        job.state, job.error = "error", "Qualcosa è andato storto durante la preparazione del file audio."
        for w in workers:
            w.cancel()


# ------------------------------------------------------------- spazio su disco

def _dir_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    for p in path.rglob("*"):
        if p.is_file():
            try:
                total += p.stat().st_size
            except OSError:
                pass
    return total


def _file_bytes(path: Path) -> int:
    try:
        return path.stat().st_size if path.is_file() else 0
    except OSError:
        return 0


def storage_bytes() -> int:
    return _dir_bytes(CACHE_DIR) + _dir_bytes(EXPORT_DIR)


def storage_summary(docs: List[Dict[str, Any]], limit_mb: int) -> Dict[str, Any]:
    """Dettaglio dello spazio occupato per documento, soglia impostata e spazio libero del Mac."""
    used = storage_bytes()
    known_ids = set()
    items = []
    docs_bytes = 0
    for d in docs:
        did = d["id"]
        known_ids.add(did)
        sz = _dir_bytes(CACHE_DIR / f"doc-{did}") + _file_bytes(EXPORT_DIR / f"documento-{did}.mp3")
        if sz > 0:
            docs_bytes += sz
            items.append({
                "doc_id": did,
                "title": d["title"],
                "bytes": sz,
                "opened_at": d.get("opened_at") or d.get("created_at") or 0,
            })
    items.sort(key=lambda x: x["bytes"], reverse=True)

    # Eventuali file temporanei non legati a un documento (prove voce, vecchi file)
    other_bytes = max(0, used - docs_bytes)

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    disk = shutil.disk_usage(str(DATA_DIR))
    limit_bytes = max(0, int(limit_mb)) * 1024 * 1024
    return {
        "bytes": used,
        "other_bytes": other_bytes,
        "limit_mb": int(limit_mb),
        "limit_bytes": limit_bytes,
        "over_limit": limit_bytes > 0 and used > limit_bytes,
        "disk_free": disk.free,
        "disk_total": disk.total,
        "low_disk": disk.free < 2 * 1024 * 1024 * 1024,  # sotto 2 GB liberi sul Mac
        "items": items,
    }


def _unlink_tree(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file():
        sz = _file_bytes(path)
        try:
            path.unlink()
            return sz
        except OSError:
            return 0
    freed = _dir_bytes(path)
    shutil.rmtree(path, ignore_errors=True)
    return freed


def clear_audio(doc_ids: Optional[Sequence[int]] = None, include_other: bool = False) -> int:
    """Rimuove tutti i file audio temporanei oppure solo quelli dei documenti scelti."""
    freed = 0
    if doc_ids is None:
        for d in (CACHE_DIR, EXPORT_DIR):
            if d.exists():
                for child in list(d.iterdir()):
                    freed += _unlink_tree(child)
        return freed
    for did in doc_ids:
        freed += _unlink_tree(CACHE_DIR / f"doc-{did}")
        freed += _unlink_tree(EXPORT_DIR / f"documento-{did}.mp3")
    if include_other and CACHE_DIR.exists():
        for child in list(CACHE_DIR.iterdir()):
            if not child.name.startswith("doc-"):
                freed += _unlink_tree(child)
    return freed
