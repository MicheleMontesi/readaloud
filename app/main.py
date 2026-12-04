"""Server locale di Lettore Vocale: API, interfaccia e spegnimento."""
import asyncio
import datetime
import os
import re
import signal
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, parsers, tts

PORT = int(os.environ.get("LETTORE_PORT", "8765"))
IDLE_GRACE = float(os.environ.get("LETTORE_IDLE_GRACE", "8"))
DROP_GRACE = float(os.environ.get("LETTORE_DROP_GRACE", "60"))
STATIC_DIR = Path(__file__).resolve().parent.parent / "static"
MAX_UPLOAD = 200 * 1024 * 1024
ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
ALLOWED_ORIGINS = {f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"}

SPEEDS = {0.75, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0}
THEMES = {"light", "sepia", "dark"}
FONTS = {"sans", "serif"}
MESI = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio",
        "agosto", "settembre", "ottobre", "novembre", "dicembre"]
SAMPLES = {
    "it": "Ciao, sono {name}. Leggerò i tuoi documenti con calma e chiarezza, un paragrafo alla volta.",
    "en": "Hi, I'm {name}. I can read your English documents aloud, one paragraph at a time.",
}

_background: set = set()
_live_clients = 0
_closing_hint = False
_idle_task: Optional["asyncio.Task[Any]"] = None
_stopping: Optional[asyncio.Event] = None


def _spawn(coro: Any) -> "asyncio.Task[Any]":
    task = asyncio.ensure_future(coro)
    _background.add(task)  # tiene un riferimento finché il lavoro in sottofondo non finisce
    task.add_done_callback(_background.discard)
    return task


def _stop_now() -> None:
    if _stopping is not None:
        _stopping.set()
    asyncio.get_running_loop().call_later(0.25, os.kill, os.getpid(), signal.SIGTERM)


async def _shutdown_after_grace(delay: float) -> None:
    """Attende la finestra di grazia (8s su chiusura tab, 60s su caduta rete/risveglio) prima di spegnere."""
    try:
        while True:
            await asyncio.sleep(delay)
            if _live_clients > 0:
                return
            if any(j.state == "running" for j in tts.jobs.values()):
                continue  # non interrompe un'esportazione MP3 in corso
            _stop_now()
            return
    except asyncio.CancelledError:
        return


@asynccontextmanager
async def lifespan(_app: FastAPI):  # type: ignore[no-untyped-def]
    global _stopping
    _stopping = asyncio.Event()
    db.init()
    yield
    _stopping.set()


app = FastAPI(title="Lettore Vocale", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def local_only(request: Request, call_next):  # type: ignore[no-untyped-def]
    # Solo questo Mac: niente DNS rebinding, e le modifiche richiedono un'intestazione
    # che una pagina web esterna non può inviare senza permesso.
    if request.headers.get("host") not in ALLOWED_HOSTS:
        return JSONResponse({"detail": "Accesso non consentito."}, status_code=403)
    if request.method not in ("GET", "HEAD"):
        is_bye = request.url.path == "/api/bye" and request.headers.get("origin") in ALLOWED_ORIGINS
        if not is_bye and request.headers.get("x-lettore") != "1":
            return JSONResponse({"detail": "Accesso non consentito."}, status_code=403)
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"  # dopo un aggiornamento si vede subito la nuova interfaccia
    return response


def _dump(model: BaseModel) -> Dict[str, Any]:
    return getattr(model, "model_dump", model.dict)(exclude_none=True)


def _check_voice(voice: str, rate: str) -> None:
    if voice not in tts.VOICE_IDS or rate not in tts.BASE_RATES:
        raise HTTPException(400, "Voce non valida.")


# ----------------------------------------------------------------------- base

@app.get("/api/health")
def health() -> Dict[str, Any]:
    return {"ok": True, "app": "lettore-vocale"}


@app.get("/api/voices")
def voices() -> List[Dict[str, str]]:
    return tts.VOICES


@app.get("/api/live")
async def live(request: Request) -> StreamingResponse:
    """Connessione silenziosa per sapere se almeno una scheda del browser è ancora aperta."""
    async def stream():  # type: ignore[no-untyped-def]
        global _live_clients, _idle_task, _closing_hint
        _live_clients += 1
        _closing_hint = False
        if _idle_task is not None and not _idle_task.done():
            _idle_task.cancel()
            _idle_task = None
        try:
            yield "retry: 1000\n: ok\n\n"
            ticks = 0
            while _stopping is None or not _stopping.is_set():
                if await request.is_disconnected():
                    break
                await asyncio.sleep(0.5)
                ticks += 1
                if ticks >= 30:  # ping leggero ogni 15s
                    ticks = 0
                    yield ": ping\n\n"
        finally:
            _live_clients = max(0, _live_clients - 1)
            if _live_clients == 0 and (_stopping is None or not _stopping.is_set()):
                delay = IDLE_GRACE if _closing_hint else DROP_GRACE
                _idle_task = _spawn(_shutdown_after_grace(delay))

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/bye")
async def tab_closing() -> Dict[str, bool]:
    """Segnale leggero inviato dal tab su pagehide per distinguere chiusura tab da Stop/risveglio."""
    global _closing_hint, _idle_task
    _closing_hint = True
    # Se la connessione SSE si era già chiusa un attimo prima, accorcia subito il timer da 60s a 8s
    if _live_clients == 0 and (_stopping is None or not _stopping.is_set()):
        if _idle_task is not None and not _idle_task.done():
            _idle_task.cancel()
        _idle_task = _spawn(_shutdown_after_grace(IDLE_GRACE))
    return {"ok": True}


@app.post("/api/shutdown")
async def shutdown() -> Dict[str, bool]:
    _stop_now()
    return {"ok": True}


# ---------------------------------------------------------------- impostazioni

class SettingsIn(BaseModel):
    voice: Optional[str] = None
    speed: Optional[float] = None
    base_rate: Optional[str] = None
    theme: Optional[str] = None
    font_size: Optional[int] = None
    font_family: Optional[str] = None
    clean_text: Optional[bool] = None
    replace_urls: Optional[bool] = None
    auto_scroll: Optional[bool] = None
    storage_limit_mb: Optional[int] = None
    pronunciations: Optional[List[List[str]]] = None


@app.get("/api/settings")
def get_settings() -> Dict[str, Any]:
    return db.get_settings()


@app.put("/api/settings")
def put_settings(body: SettingsIn) -> Dict[str, Any]:
    patch = _dump(body)
    bad = HTTPException(400, "Impostazione non valida.")
    if "voice" in patch and patch["voice"] not in tts.VOICE_IDS:
        raise bad
    if "speed" in patch and round(patch["speed"], 2) not in SPEEDS:
        raise bad
    if "base_rate" in patch and patch["base_rate"] not in tts.BASE_RATES:
        raise bad
    if "theme" in patch and patch["theme"] not in THEMES:
        raise bad
    if "font_family" in patch and patch["font_family"] not in FONTS:
        raise bad
    if "font_size" in patch and not 14 <= patch["font_size"] <= 36:
        raise bad
    if "storage_limit_mb" in patch and not (patch["storage_limit_mb"] == 0 or 50 <= patch["storage_limit_mb"] <= 10240):
        raise bad
    if "pronunciations" in patch:
        pairs = patch["pronunciations"]
        if len(pairs) > 500 or any(len(p) != 2 or len(p[0]) > 100 or len(p[1]) > 200 for p in pairs):
            raise bad
        patch["pronunciations"] = [[p[0].strip(), p[1].strip()] for p in pairs if p[0].strip()]
    return db.update_settings(patch)


# ------------------------------------------------------------------- documenti

def _read_upload(file: UploadFile) -> bytes:
    data = file.file.read(MAX_UPLOAD + 1)
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "Il file è troppo grande (massimo 200 MB).")
    return data


@app.post("/api/pdf-info")
def pdf_info(file: UploadFile = File(...)) -> Dict[str, int]:
    try:
        return {"pages": parsers.pdf_page_count(_read_upload(file))}
    except parsers.ParseError as e:
        raise HTTPException(422, str(e))


@app.post("/api/documents")
def upload_document(
    file: UploadFile = File(...),
    page_from: Optional[int] = Form(None),
    page_to: Optional[int] = Form(None),
) -> Dict[str, Any]:
    data = _read_upload(file)
    s = db.get_settings()
    try:
        parsed = parsers.parse_file(file.filename or "documento", data, s["clean_text"], s["replace_urls"], page_from, page_to)
    except parsers.ParseError as e:
        raise HTTPException(422, str(e))
    except Exception:
        raise HTTPException(422, "Non sono riuscito a leggere questo documento: potrebbe essere danneggiato.")
    title = parsed["title"]
    if parsed["kind"] == "pdf" and page_from and page_to:
        title = f"{title} (pagine {page_from}–{page_to})"
    doc_id = db.add_document(title, parsed["kind"], parsed["paragraphs"], parsed["toc"])
    return {"id": doc_id, "title": title, "total": len(parsed["paragraphs"])}


class PasteIn(BaseModel):
    title: str = ""
    text: str


@app.post("/api/documents/text")
def paste_document(body: PasteIn) -> Dict[str, Any]:
    if not body.text.strip():
        raise HTTPException(400, "Incolla del testo prima di continuare.")
    if len(body.text) > 5_000_000:
        raise HTTPException(413, "Il testo è troppo lungo: salvalo in un file e caricalo come documento.")
    today = datetime.date.today()
    title = body.title.strip()[:200] or f"Testo incollato del {today.day} {MESI[today.month - 1]} {today.year}"
    s = db.get_settings()
    try:
        parsed = parsers.parse_pasted(body.text, title, s["clean_text"], s["replace_urls"])
    except parsers.ParseError as e:
        raise HTTPException(422, str(e))
    doc_id = db.add_document(parsed["title"], parsed["kind"], parsed["paragraphs"], parsed["toc"])
    return {"id": doc_id, "title": parsed["title"], "total": len(parsed["paragraphs"])}


@app.get("/api/documents")
def list_documents() -> List[Dict[str, Any]]:
    return db.list_documents()


@app.get("/api/documents/{doc_id}")
def get_document(doc_id: int) -> Dict[str, Any]:
    doc = db.get_document(doc_id)
    if doc is None:
        raise HTTPException(404, "Documento non trovato.")
    return doc


@app.delete("/api/documents/{doc_id}")
def delete_document(doc_id: int) -> Dict[str, bool]:
    if not db.delete_document(doc_id):
        raise HTTPException(404, "Documento non trovato.")
    tts.clear_audio([doc_id])  # elimina anche eventuali file audio del documento rimosso
    return {"ok": True}


class PositionIn(BaseModel):
    position: int


@app.put("/api/documents/{doc_id}/position")
def set_position(doc_id: int, body: PositionIn) -> Dict[str, bool]:
    if not db.set_position(doc_id, body.position):
        raise HTTPException(404, "Documento non trovato.")
    return {"ok": True}


class BookmarkIn(BaseModel):
    idx: int
    label: str = ""


@app.post("/api/documents/{doc_id}/bookmarks")
def add_bookmark(doc_id: int, body: BookmarkIn) -> Dict[str, Any]:
    texts = db.get_texts(doc_id, body.idx, body.idx + 1)
    if body.idx < 0 or not texts:
        raise HTTPException(404, "Paragrafo non trovato.")
    label = body.label.strip()[:120] or " ".join(texts[0].split()[:8])
    return db.add_bookmark(doc_id, body.idx, label)


@app.delete("/api/bookmarks/{bookmark_id}")
def delete_bookmark(bookmark_id: int) -> Dict[str, bool]:
    if not db.delete_bookmark(bookmark_id):
        raise HTTPException(404, "Segnalibro non trovato.")
    return {"ok": True}


# ----------------------------------------------------------------------- audio

@app.get("/api/documents/{doc_id}/audio/{idx}")
async def paragraph_audio(doc_id: int, idx: int, voice: str = db.DEFAULT_VOICE, rate: str = "+0%") -> FileResponse:
    _check_voice(voice, rate)
    texts = db.get_texts(doc_id, idx, idx + 1 + tts.PREFETCH_AHEAD) if idx >= 0 else []
    if not texts:
        raise HTTPException(404, "Paragrafo non trovato.")
    prons = db.get_settings()["pronunciations"]
    spoken = [tts.speakable(t, prons) for t in texts]
    try:
        path = await tts.synthesize(spoken[0], voice, rate, doc_id=doc_id)
    except tts.TTSError as e:
        raise HTTPException(503, str(e))
    _spawn(tts.prefetch(spoken[1:], voice, rate, doc_id=doc_id))
    return FileResponse(path, media_type="audio/mpeg", headers={"Cache-Control": "no-store"})


@app.get("/api/documents/{doc_id}/timings/{idx}")
def paragraph_timings(doc_id: int, idx: int, voice: str = db.DEFAULT_VOICE, rate: str = "+0%") -> List[List[Any]]:
    _check_voice(voice, rate)
    texts = db.get_texts(doc_id, idx, idx + 1) if idx >= 0 else []
    if not texts:
        raise HTTPException(404, "Paragrafo non trovato.")
    spoken = tts.speakable(texts[0], db.get_settings()["pronunciations"])
    return tts.load_timings(tts.cache_path(spoken, voice, rate, doc_id=doc_id))


@app.get("/api/voice-sample")
async def voice_sample(voice: str, rate: str = "+0%") -> FileResponse:
    _check_voice(voice, rate)
    info = next(v for v in tts.VOICES if v["id"] == voice)
    try:
        path = await tts.synthesize(SAMPLES[info["lang"]].format(name=info["name"]), voice, rate)
    except tts.TTSError as e:
        raise HTTPException(503, str(e))
    return FileResponse(path, media_type="audio/mpeg", headers={"Cache-Control": "no-store"})


# --------------------------------------------------------------- esportazione

class ExportIn(BaseModel):
    voice: str = db.DEFAULT_VOICE
    rate: str = "+0%"


def _job(job_id: str) -> tts.ExportJob:
    job = tts.jobs.get(job_id)
    if job is None:
        raise HTTPException(404, "Preparazione non trovata.")
    return job


@app.post("/api/documents/{doc_id}/export")
async def start_export(doc_id: int, body: ExportIn) -> Dict[str, Any]:
    _check_voice(body.voice, body.rate)
    title = db.get_title(doc_id)
    if title is None:
        raise HTTPException(404, "Documento non trovato.")
    for job in tts.jobs.values():
        if job.doc_id == doc_id and job.state == "running":
            return job.public()
    prons = db.get_settings()["pronunciations"]
    texts = [tts.speakable(t, prons) for t in db.get_texts(doc_id)]
    job = tts.ExportJob(doc_id, title, len(texts))
    tts.jobs[job.id] = job
    job.task = _spawn(tts.run_export(job, texts, body.voice, body.rate))
    return job.public()


@app.get("/api/exports/{job_id}")
def export_status(job_id: str) -> Dict[str, Any]:
    return _job(job_id).public()


@app.delete("/api/exports/{job_id}")
def cancel_export(job_id: str) -> Dict[str, Any]:
    job = _job(job_id)
    if job.state == "running":
        job.state = "cancelled"
        if job.task is not None:
            job.task.cancel()
    return job.public()


@app.get("/api/exports/{job_id}/file")
def export_file(job_id: str) -> FileResponse:
    job = _job(job_id)
    if job.state != "done" or job.path is None or not job.path.exists():
        raise HTTPException(404, "Il file non è più disponibile: preparalo di nuovo.")
    name = re.sub(r'[\\/:*?"<>|]+', " ", job.title).strip() or "documento"
    return FileResponse(job.path, media_type="audio/mpeg", filename=f"{name}.mp3")


# ------------------------------------------------------------- spazio su disco

class ClearAudioIn(BaseModel):
    doc_ids: Optional[List[int]] = None
    include_other: bool = False


@app.get("/api/storage")
def storage() -> Dict[str, Any]:
    s = db.get_settings()
    return tts.storage_summary(db.list_documents(), s["storage_limit_mb"])


@app.delete("/api/storage/audio")
def clear_storage() -> Dict[str, Any]:
    freed = tts.clear_audio()
    summary = storage()
    summary["freed"] = freed
    return summary


@app.post("/api/storage/audio/clear")
def clear_storage_selected(body: ClearAudioIn) -> Dict[str, Any]:
    freed = tts.clear_audio(body.doc_ids, include_other=body.include_other)
    summary = storage()
    summary["freed"] = freed
    return summary


app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")


def run() -> None:
    import uvicorn

    print(f"Lettore Vocale avviato: apri http://127.0.0.1:{PORT} nel browser (Ctrl+C per fermare)", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")


if __name__ == "__main__":
    run()
