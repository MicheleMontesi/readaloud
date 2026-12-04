# ReadAloud

A lightweight local macOS desktop app for listening to long documents with neural voices via `edge-tts` and live word-level highlighting.

Built to run comfortably on older MacBook Airs (low RAM, Intel or Apple Silicon): no Electron, no Node.js runtime, no `ffmpeg`, and no Homebrew required. The UI is in Italian, defaulting to `it-IT-GiuseppeMultilingualNeural` (with additional Italian and English voices included).

## Features

- **Document import & cleanup:** PDF (with optional page range selection, repeated header/footer removal, hyphen rejoining, footnote/URL cleanup, and scanned-PDF detection), Word (`.docx`), EPUB, plain text (`.txt`, `.md`), and quick pasted text.
- **Instant playback & prefetching:** splits long documents into sentence-aligned paragraphs, generates the current paragraph on demand, and prefetches the next 3 paragraphs in the background with exponential backoff retry.
- **Word-level highlighting:** captures `WordBoundary` timestamps from `edge-tts` to highlight each word in sync with playback (including click-a-word seeking, `0.75x`–`2.0x` speed control, and custom pronunciation rules).
- **Reader experience:** Light, Sepia, and Dark themes; Sans-serif / Serif toggle and font size controls; bookmarks, chapter/page index, sleep timer, macOS Media Session controls (`F7`/`F8`/`F9` and Bluetooth headphones), and Screen Wake Lock while listening.
- **Full MP3 export without `ffmpeg`:** concatenates uniform `edge-tts` MP3 streams in pure Python after stripping intermediate ID3 tags, with progress bar and cancellation.
- **Local library & storage control:** SQLite persistence (`~/.readaloud/library.db`) with automatic resume, per-document audio disk usage breakdown, free Mac disk space indicator, and configurable warning threshold.
- **Native macOS bundle:** installs `/Applications/ReadAloud.app` with a compiled Swift menu bar controller that opens the browser, prevents duplicate instances, and shuts down automatically ~8 seconds after the last browser tab closes (while staying alive across macOS sleep/wake).

## Requirements

- macOS 10.15+ (Intel or Apple Silicon)
- Python 3.9–3.12 (or `uv`)
- Internet connection for speech synthesis (`edge-tts`)

## Installation (macOS)

### One-line install (no git required)

```bash
curl -fsSL https://raw.githubusercontent.com/MicheleMontesi/readaloud/main/scripts/install.sh | bash
```

### From a local clone

```bash
git clone https://github.com/MicheleMontesi/readaloud.git
cd readaloud
./scripts/install.sh
```

The installer:
1. Creates an isolated virtual environment in `~/.readaloud/venv` and copies the app files to `~/.readaloud/src`.
2. Builds `/Applications/ReadAloud.app` with generated icons and a native menu bar launcher.

Launch **ReadAloud** from Applications (or pin it to the Dock).

### Gatekeeper note

If macOS blocks the first launch because the bundle is unsigned:
- Right-click **ReadAloud** in Applications → **Open** → **Open**, or run:
  ```bash
  xattr -dr com.apple.quarantine "/Applications/ReadAloud.app"
  ```

### Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/MicheleMontesi/readaloud/main/scripts/uninstall.sh | bash
# Or remove everything including ~/.readaloud/library.db:
curl -fsSL https://raw.githubusercontent.com/MicheleMontesi/readaloud/main/scripts/uninstall.sh | bash -s -- --all
```

## Development & Tests

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m app.main
```

Open `http://127.0.0.1:8765` in your browser.

Run the unit test suite (standard library `unittest`, no extra dev dependencies):

```bash
.venv/bin/python -m unittest discover -s tests -v
```

## Project Layout

```text
app/
  main.py          FastAPI routes, localhost CSRF guard, SSE tab lifecycle
  db.py            SQLite schema and queries (WAL mode)
  parsers.py       PDF/DOCX/EPUB/TXT/MD extraction, cleanup, sentence chunking
  tts.py           edge-tts wrapper, WordBoundary timings, prefetch, MP3 merge
static/
  index.html       Single-page Italian reader UI
  styles.css       Light / Sepia / Dark themes
  app.js           Playback, word sync, Media Session, Wake Lock, storage UI
macos/
  launcher.swift   Native AppKit menu bar launcher & server supervisor
  make_icons.py    Pure-Python icon generator (AppIcon.icns + MenuBarIcon.png)
  menubar.js       JXA fallback menu bar script if swiftc is unavailable
scripts/
  install.sh       One-shot macOS installer
  uninstall.sh     Clean uninstaller
tests/
  test_parsers.py
  test_tts_and_db.py
```

## License

MIT — see [LICENSE](LICENSE).
