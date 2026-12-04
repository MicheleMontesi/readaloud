"""Estrazione, pulizia e suddivisione in blocchi del testo (PDF, DOCX, EPUB, TXT, MD, testo incollato)."""
from __future__ import annotations

import bisect
import io
import math
import os
import re
import tempfile
import warnings
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

Para = Dict[str, Any]  # {"text": str, "page": Optional[int], "heading": bool}

SUPPORTED = {".pdf": "pdf", ".docx": "docx", ".epub": "epub", ".txt": "txt", ".md": "md", ".markdown": "md"}

TARGET_CHARS = 900   # lunghezza ideale di un blocco lungo
MAX_CHARS = 1000     # nessun blocco supera questa lunghezza
SHORT_CHARS = 200    # sotto questa soglia un paragrafo viene unito al vicino
MERGE_LIMIT = 700    # ...purché il risultato resti sotto questa lunghezza
LONG_URL = 40        # indirizzi web più lunghi di così vengono ripuliti

SCAN_MESSAGE = (
    "Questo PDF sembra composto da immagini scansionate e non contiene testo leggibile. "
    "Serve una versione del documento in cui il testo si possa selezionare."
)


class ParseError(Exception):
    """Errore con un messaggio già pronto da mostrare all'utente."""


_CHAR_FIXES = str.maketrans({
    "\u00ad": "", "\u200b": "", "\ufeff": "", "\u00a0": " ", "\t": " ",
    "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl",
})
_WORD = re.compile(r"\w")
_HYPHEN_BREAK = re.compile(r"(\w)-[ ]*\n[ ]*(?=[a-zà-öø-ÿ])")
_NEWLINES = re.compile(r"[ ]*\n\s*")
_SPACES = re.compile(r" {2,}")
_SPACE_BEFORE_PUNCT = re.compile(r" +([,.;:!?])")
_NOTES = re.compile(r"\s?\[\d{1,4}(?:\s*[,\-–]\s*\d{1,4})*\]")
_URL = re.compile(r"(?:https?://|www\.)[^\s<>\"'»”)\]]+", re.I)
_PAGE_NUM = re.compile(
    r"^[\s\-–—]*(?:pag(?:ina|\.)?|p\.|page)?\s*\d{1,4}(?:\s*(?:/|di|of)\s*\d{1,4})?[\s\-–—]*$", re.I
)
_TERMINAL = tuple(".!?…:;\"'»”’)")


# --------------------------------------------------------------------- pulizia

def _join_lines(text: str, clean: bool) -> str:
    """Unisce le righe di un paragrafo; con la pulizia ricongiunge le parole spezzate dal trattino."""
    text = text.translate(_CHAR_FIXES)
    if clean:
        text = _HYPHEN_BREAK.sub(r"\1", text)
    return _NEWLINES.sub(" ", text).strip()


def clean_text(text: str, replace_urls: bool = True) -> str:
    """Toglie note tipo [1], ripulisce gli indirizzi web lunghi e gli spazi multipli."""
    text = _NOTES.sub("", text)

    def url(m: "re.Match[str]") -> str:
        u, tail = m.group(0), ""
        while u and u[-1] in ".,;:!?":
            u, tail = u[:-1], u[-1] + tail
        if len(u) < LONG_URL:
            return u + tail
        return ("link" if replace_urls else "") + tail

    text = _URL.sub(url, text)
    text = _SPACES.sub(" ", text)
    return _SPACE_BEFORE_PUNCT.sub(r"\1", text).strip()


def _finish(paras: List[Para], clean: bool, replace_urls: bool) -> List[Para]:
    out = []
    for p in paras:
        text = _join_lines(p["text"], clean)
        text = clean_text(text, replace_urls) if clean else _SPACES.sub(" ", text)
        if _WORD.search(text):  # niente blocchi fatti solo di simboli (es. "* * *")
            out.append({"text": text, "page": p.get("page"), "heading": bool(p.get("heading"))})
    return out


# ------------------------------------------------------------------ suddivisione

_SENT_END = re.compile(r"[.!?…]+[\"'»”’)\]]*\s+")
_CLAUSE_END = re.compile(r"[;:,]\s+")


def _cut(text: str, pattern: "re.Pattern[str]", need_capital: bool) -> List[str]:
    parts, start = [], 0
    for m in pattern.finditer(text):
        nxt = text[m.end():m.end() + 1]
        if need_capital and not (nxt.isupper() or nxt in "\"'«“(["):
            continue  # "art. 5", "ecc. e" non sono fine frase
        parts.append(text[start:m.end()].strip())
        start = m.end()
    tail = text[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def split_long(text: str, limit: int = MAX_CHARS, target: int = TARGET_CHARS, level: int = 0) -> List[str]:
    """Spezza un testo lungo in blocchi bilanciati, solo a fine frase (poi a ; : , se una frase è enorme)."""
    if len(text) <= limit:
        return [text]
    if level == 0:
        parts = _cut(text, _SENT_END, True)
    elif level == 1:
        parts = _cut(text, _CLAUSE_END, False)
    elif level == 2:
        parts = text.split()
    else:
        return [text[i:i + limit] for i in range(0, len(text), limit)]
    if len(parts) <= 1:
        return split_long(text, limit, target, level + 1)

    goal = len(text) / math.ceil(len(text) / target)
    chunks: List[str] = []
    cur = ""
    for part in parts:
        if len(part) > limit:
            if cur:
                chunks.append(cur)
                cur = ""
            chunks.extend(split_long(part, limit, target, level + 1))
            continue
        if cur and len(cur) + 1 + len(part) > limit:
            chunks.append(cur)
            cur = ""
        cur = cur + " " + part if cur else part
        if len(cur) >= goal:
            chunks.append(cur)
            cur = ""
    if cur:
        chunks.append(cur)
    return chunks


def chunk(paras: List[Para]) -> List[Para]:
    """Paragrafi -> blocchi da leggere: spezza i lunghi, unisce i cortissimi vicini."""
    pieces = []
    for p in paras:
        for i, text in enumerate(split_long(p["text"])):
            pieces.append({"text": text, "page": p.get("page"), "heading": bool(p.get("heading")) and i == 0})
    out: List[Para] = []
    for c in pieces:
        prev = out[-1] if out else None
        if (
            prev is not None
            and not prev["heading"] and not c["heading"]
            and prev["page"] == c["page"]
            and (len(prev["text"]) < SHORT_CHARS or len(c["text"]) < SHORT_CHARS)
            and len(prev["text"]) + len(c["text"]) < MERGE_LIMIT
        ):
            prev["text"] += "\n" + c["text"]
        else:
            out.append(c)
    return out


def _map_toc(entries: List[Tuple[int, str, int]], chunks: List[Para]) -> List[Dict[str, Any]]:
    pages = [c["page"] or 0 for c in chunks]
    toc = []
    for level, title, page in entries:
        idx = bisect.bisect_left(pages, page)
        if idx < len(chunks) and title.strip():
            toc.append({"title": title.strip(), "idx": idx, "level": level})
    return toc


def _build(title: str, kind: str, paras: List[Para], toc_entries: List[Tuple[int, str, int]]) -> Dict[str, Any]:
    chunks = chunk(paras)
    if not chunks:
        raise ParseError("Non ho trovato testo da leggere in questo documento.")
    return {"title": title[:200], "kind": kind, "paragraphs": chunks, "toc": _map_toc(toc_entries, chunks)}


# ------------------------------------------------------------------------- PDF

def _open_pdf(data: bytes) -> Any:
    try:
        import pymupdf as fitz
    except ImportError:
        import fitz

    try:
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception:
        raise ParseError("Non riesco ad aprire questo PDF: potrebbe essere danneggiato.")
    if doc.needs_pass:
        doc.close()
        raise ParseError(
            "Questo PDF è protetto da password. Aprilo, salvane una copia senza password e riprova."
        )
    return doc


def pdf_page_count(data: bytes) -> int:
    with _open_pdf(data) as doc:
        return doc.page_count


def _drop_headers_footers(pages: List[Tuple[int, List[Tuple[float, float, str]]]]) -> List[Tuple[int, List[Tuple[float, float, str]]]]:
    """Toglie numeri di pagina isolati e intestazioni/piè di pagina ripetuti uguali tra le pagine."""

    def key(t: str) -> str:
        return re.sub(r"\d+", "#", re.sub(r"\s+", " ", t.lower())).strip()

    def in_margin(top: float, bottom: float) -> bool:
        return bottom < 0.15 or top > 0.85

    repeated = set()
    if len(pages) >= 3:
        counts: Counter = Counter()
        for _, blocks in pages:
            counts.update({key(t) for top, bottom, t in blocks if in_margin(top, bottom)})
        need = max(3, int(len(pages) * 0.4))
        repeated = {k for k, c in counts.items() if c >= need}
    return [
        (pno, [(a, b, t) for a, b, t in blocks
               if not _PAGE_NUM.match(t) and not (in_margin(a, b) and key(t) in repeated)])
        for pno, blocks in pages
    ]


def _merge_broken(paras: List[Para], clean: bool) -> List[Para]:
    """Riunisce paragrafi spezzati da un cambio pagina o colonna (finisce senza punto, riparte minuscolo)."""
    out: List[Para] = []
    for p in paras:
        prev = out[-1] if out else None
        if prev and prev["text"] and p["text"] and not prev["text"].endswith(_TERMINAL) and p["text"][0].islower():
            if clean and prev["text"].endswith("-") and prev["text"][-2:-1].isalpha():
                prev["text"] = prev["text"][:-1] + p["text"]
            else:
                prev["text"] += " " + p["text"]
        else:
            out.append(p)
    return out


def _parse_pdf(data: bytes, clean: bool, replace_urls: bool, page_from: Optional[int], page_to: Optional[int]) -> Tuple[List[Para], List[Tuple[int, str, int]]]:
    with _open_pdf(data) as doc:
        n = doc.page_count
        first = max(1, page_from or 1)
        last = min(n, page_to or n)
        if first > last:
            raise ParseError(f"Intervallo di pagine non valido: il documento ha {n} pagine.")
        pages = []
        for pno in range(first - 1, last):
            page = doc[pno]
            height = page.rect.height or 1.0
            blocks = []
            for b in page.get_text("blocks", sort=True):
                if b[6] != 0:  # 1 = immagine
                    continue
                text = b[4].translate(_CHAR_FIXES).strip()
                if text:
                    blocks.append((b[1] / height, b[3] / height, text))
            pages.append((pno + 1, blocks))
        toc_entries = [(lvl, title, pg) for lvl, title, pg in doc.get_toc(simple=True) if first <= pg <= last]

    letters = sum(len(_WORD.findall(t)) for _, blocks in pages for _, _, t in blocks)
    if letters < max(40, 15 * len(pages)):
        raise ParseError(SCAN_MESSAGE)

    if clean:
        pages = _drop_headers_footers(pages)
    paras = [{"text": _join_lines(t, clean), "page": pno, "heading": False} for pno, blocks in pages for _, _, t in blocks]
    return _finish(_merge_broken(paras, clean), clean, replace_urls), toc_entries


# ------------------------------------------------------------------------ DOCX

def _parse_docx(data: bytes) -> List[Para]:
    try:
        import docx
        from docx.table import Table
        from docx.text.paragraph import Paragraph

        document = docx.Document(io.BytesIO(data))
    except Exception:
        raise ParseError("Non riesco ad aprire questo file Word: potrebbe essere danneggiato.")
    paras: List[Para] = []
    for child in document.element.body.iterchildren():
        tag = child.tag.rsplit("}", 1)[-1]
        if tag == "p":
            p = Paragraph(child, document)
            try:
                style = (p.style.name or "").lower() if p.style is not None else ""
            except Exception:
                style = ""
            paras.append({"text": p.text, "page": None, "heading": style.startswith(("heading", "titolo", "title"))})
        elif tag == "tbl":
            for row in Table(child, document).rows:
                cells: List[str] = []
                for cell in row.cells:
                    t = cell.text.strip()
                    if t and (not cells or cells[-1] != t):  # le celle unite si ripetono
                        cells.append(t)
                if cells:
                    paras.append({"text": " · ".join(cells), "page": None, "heading": False})
    return paras


# ------------------------------------------------------------------------ EPUB

_EPUB_BLOCKS = ["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "blockquote", "pre", "dt", "dd", "figcaption", "td"]


def _parse_epub(data: bytes, clean: bool) -> Tuple[Optional[str], List[Para]]:
    import ebooklib
    from bs4 import BeautifulSoup
    from ebooklib import epub

    with tempfile.NamedTemporaryFile(suffix=".epub", delete=False) as tmp:
        tmp.write(data)
        path = tmp.name
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            book = epub.read_epub(path, options={"ignore_ncx": True})
    except Exception:
        raise ParseError("Non riesco ad aprire questo EPUB: potrebbe essere danneggiato o protetto.")
    finally:
        os.unlink(path)

    meta = book.get_metadata("DC", "title")
    title = meta[0][0].strip() if meta and meta[0] and meta[0][0] else None
    paras: List[Para] = []
    for idref, _linear in book.spine:
        item = book.get_item_with_id(idref)
        if item is None or item.get_type() != ebooklib.ITEM_DOCUMENT:
            continue
        soup = BeautifulSoup(item.get_content(), "html.parser")
        for tag in soup(["script", "style", "head", "nav"]):
            tag.decompose()
        if clean:
            for tag in soup.find_all("sup"):  # richiami di nota
                tag.decompose()
        for br in soup.find_all("br"):
            br.replace_with("\n")
        found = False
        for el in soup.find_all(_EPUB_BLOCKS):
            if el.find_parent(_EPUB_BLOCKS):
                continue
            found = True
            is_heading = el.name[0] == "h" and el.name[1:].isdigit()
            paras.append({"text": el.get_text(), "page": None, "heading": is_heading})
        if not found:
            body = soup.body or soup
            paras.extend({"text": line, "page": None, "heading": False} for line in body.get_text("\n").split("\n"))
    return title, paras


# -------------------------------------------------------------------- TXT / MD

def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp1252"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            pass
    return data.decode("latin-1")


_MD_NEW_PARA = re.compile(r"^\s{0,3}(#{1,6}\s|[-*+]\s+|\d+[.)]\s+)")
_MD_SKIP = re.compile(r"^\s*(([-*_]\s*){3,}|\|?[\s:\-|]+\|?)$")  # righe orizzontali e separatori di tabella


def _md_inline(t: str) -> str:
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"<[^>]+>", "", t)
    t = re.sub(r"\*\*|__|`", "", t)
    t = re.sub(r"(?<!\w)[*_](?=\S)(.+?)(?<=\S)[*_](?!\w)", r"\1", t)
    t = re.sub(r"^\s*>\s?", "", t)
    t = re.sub(r"^\s*[-*+]\s+", "", t)
    return t.strip(" |").replace(" | ", ", ")


def _md_block(block: str) -> List[Para]:
    out: List[Para] = []
    for line in block.split("\n"):
        if not line.strip() or _MD_SKIP.match(line):
            continue
        if line.lstrip().startswith("#"):
            out.append({"text": _md_inline(line.strip().lstrip("#")), "page": None, "heading": True})
        elif _MD_NEW_PARA.match(line) or not out or out[-1]["heading"]:
            out.append({"text": _md_inline(line), "page": None, "heading": False})
        else:
            out[-1]["text"] += "\n" + _md_inline(line)
    return out


def _parse_plain(text: str, markdown: bool) -> List[Para]:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if markdown:
        text = re.sub(r"^\s*(```|~~~).*$", "", text, flags=re.M)
    blocks = re.split(r"\n[ \t]*\n", text)
    if len(blocks) == 1 and "\n" in text.strip():
        blocks = text.split("\n")  # niente righe vuote: un paragrafo per riga
    paras: List[Para] = []
    for block in blocks:
        if markdown:
            paras.extend(_md_block(block))
        else:
            paras.append({"text": block, "page": None, "heading": False})
    return paras


# -------------------------------------------------------------- punti d'ingresso

def parse_file(
    filename: str,
    data: bytes,
    clean: bool = True,
    replace_urls: bool = True,
    page_from: Optional[int] = None,
    page_to: Optional[int] = None,
) -> Dict[str, Any]:
    ext = Path(filename).suffix.lower()
    if ext == ".doc":
        raise ParseError("I file .doc (Word vecchio) non sono supportati: aprilo con Word o Pages e salvalo come .docx.")
    kind = SUPPORTED.get(ext)
    if not kind:
        raise ParseError("Questo tipo di file non è supportato. Puoi caricare PDF, Word (.docx), EPUB, testo (.txt) o Markdown (.md).")
    if not data:
        raise ParseError("Il file è vuoto.")
    title = Path(filename).stem.strip() or "Documento senza titolo"
    toc_entries: List[Tuple[int, str, int]] = []
    if kind == "pdf":
        paras, toc_entries = _parse_pdf(data, clean, replace_urls, page_from, page_to)
    else:
        if kind == "docx":
            paras = _parse_docx(data)
        elif kind == "epub":
            epub_title, paras = _parse_epub(data, clean)
            title = epub_title or title
        else:
            paras = _parse_plain(_decode(data), kind == "md")
        paras = _finish(paras, clean, replace_urls)
    return _build(title, kind, paras, toc_entries)


def parse_pasted(text: str, title: str, clean: bool = True, replace_urls: bool = True) -> Dict[str, Any]:
    paras = _finish(_parse_plain(text, False), clean, replace_urls)
    return _build(title, "testo", paras, [])
