#!/usr/bin/env bash
set -euo pipefail

REPO="${READALOUD_REPO:-MicheleMontesi/readaloud}"
REF="${READALOUD_REF:-main}"
HOME_DIR="${READALOUD_HOME:-$HOME/.readaloud}"
APP_PATH="${READALOUD_APP_PATH:-/Applications/ReadAloud.app}"
VENV_DIR="$HOME_DIR/venv"
SRC_DIR="$HOME_DIR/src"

DL_TMP=""
STAGE_TMP=""
cleanup() {
  [[ -n "$DL_TMP" ]] && rm -rf "$DL_TMP"
  [[ -n "$STAGE_TMP" ]] && rm -rf "$STAGE_TMP"
}
trap cleanup EXIT

# Supporta sia l'esecuzione da repo locale sia `curl -fsSL ... | bash` senza git
PROJECT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  CANDIDATE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  if [[ -f "$CANDIDATE/app/main.py" && -f "$CANDIDATE/macos/make_icons.py" ]]; then
    PROJECT_DIR="$CANDIDATE"
  fi
fi

echo "==> Installazione di ReadAloud"
echo "    Cartella dati: $HOME_DIR"
echo "    Applicazione:  $APP_PATH"

if [[ -z "$PROJECT_DIR" ]]; then
  echo "==> Download dei file da GitHub ($REPO@$REF)..."
  DL_TMP="$(mktemp -d)"
  curl -fsSL "https://github.com/${REPO}/archive/refs/heads/${REF}.tar.gz" | tar -xz -C "$DL_TMP" --strip-components=1
  PROJECT_DIR="$DL_TMP"
fi

# 1. Trova Python 3 (>= 3.9) o uv
PYTHON_BIN=""
for candidate in python3 /usr/local/bin/python3 /opt/homebrew/bin/python3 \
  /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 \
  /Library/Frameworks/Python.framework/Versions/3.11/bin/python3 \
  /Library/Frameworks/Python.framework/Versions/3.10/bin/python3 \
  /Library/Frameworks/Python.framework/Versions/3.9/bin/python3; do
  if command -v "$candidate" >/dev/null 2>&1; then
    if "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; then
      PYTHON_BIN="$(command -v "$candidate")"
      break
    fi
  fi
done

USE_UV=0
if command -v uv >/dev/null 2>&1; then
  USE_UV=1
fi

if [[ -z "$PYTHON_BIN" && "$USE_UV" -eq 0 ]]; then
  echo "Errore: serve Python 3.9 o successivo (https://www.python.org/downloads/macos/)." >&2
  exit 1
fi

# 2. Copia i sorgenti in ~/.readaloud/src così il bundle .app è autonomo
mkdir -p "$HOME_DIR"
rm -rf "$SRC_DIR"
mkdir -p "$SRC_DIR"
cp -R "$PROJECT_DIR/app" "$SRC_DIR/app"
cp -R "$PROJECT_DIR/static" "$SRC_DIR/static"
cp "$PROJECT_DIR/requirements.txt" "$SRC_DIR/requirements.txt"
rm -rf "$SRC_DIR/app/__pycache__"

# 3. Ambiente virtuale isolato
echo "==> Creazione ambiente Python isolato..."
if [[ "$USE_UV" -eq 1 ]]; then
  if [[ -n "$PYTHON_BIN" ]]; then
    uv venv --clear --python "$PYTHON_BIN" "$VENV_DIR"
  else
    uv venv --clear "$VENV_DIR"
  fi
  echo "==> Installazione dipendenze con uv..."
  uv pip install --python "$VENV_DIR/bin/python" -r "$SRC_DIR/requirements.txt"
else
  echo "    Uso $PYTHON_BIN ($("$PYTHON_BIN" --version))"
  "$PYTHON_BIN" -m venv --clear "$VENV_DIR"
  echo "==> Installazione dipendenze con pip..."
  "$VENV_DIR/bin/python" -m pip install --upgrade pip >/dev/null
  "$VENV_DIR/bin/python" -m pip install -r "$SRC_DIR/requirements.txt"
fi

# 4. Costruisce il bundle .app in una cartella temporanea e lo sposta atomicamente
echo "==> Creazione di $APP_PATH..."
APP_PARENT="$(dirname "$APP_PATH")"
if [[ ! -w "$APP_PARENT" ]]; then
  echo "Errore: permessi di scrittura mancanti in $APP_PARENT." >&2
  echo "Usa un utente amministratore oppure imposta READALOUD_APP_PATH=\"\$HOME/Applications/ReadAloud.app\"." >&2
  exit 1
fi

STAGE_TMP="$(mktemp -d)"
STAGE_APP="$STAGE_TMP/ReadAloud.app"
mkdir -p "$STAGE_APP/Contents/MacOS" "$STAGE_APP/Contents/Resources"

"$VENV_DIR/bin/python" "$PROJECT_DIR/macos/make_icons.py" "$STAGE_APP/Contents/Resources"
printf '%s' "$HOME_DIR" > "$STAGE_APP/Contents/Resources/home.txt"

cat > "$STAGE_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>it</string>
  <key>CFBundleDisplayName</key>
  <string>ReadAloud</string>
  <key>CFBundleExecutable</key>
  <string>readaloud</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.michelemontesi.readaloud</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>ReadAloud</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>10.15</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

if command -v swiftc >/dev/null 2>&1; then
  swiftc -O "$PROJECT_DIR/macos/launcher.swift" -o "$STAGE_APP/Contents/MacOS/readaloud"
else
  cp "$PROJECT_DIR/macos/menubar.js" "$STAGE_APP/Contents/Resources/menubar.js"
  cat > "$STAGE_APP/Contents/MacOS/readaloud" <<EOF
#!/usr/bin/env bash
set -euo pipefail

HOME_DIR="$HOME_DIR"
APP_RES="\$(cd "\$(dirname "\$0")/../Resources" && pwd)"
PORT="\${READALOUD_PORT:-8765}"
URL="http://127.0.0.1:\${PORT}"

if curl -sf --max-time 1 "\${URL}/api/health" >/dev/null 2>&1; then
  open "\${URL}"
  exit 0
fi

mkdir -p "\$HOME_DIR"
cd "\$HOME_DIR/src"
export READALOUD_HOME="\$HOME_DIR"
export READALOUD_PORT="\$PORT"

python_pid=\$(nohup "\$HOME_DIR/venv/bin/python" -m app.main >> "\$HOME_DIR/server.log" 2>&1 </dev/null & echo \$!)
echo "\$python_pid" > "\$HOME_DIR/server.pid"

READY=0
for _ in \$(seq 1 60); do
  if curl -sf --max-time 1 "\${URL}/api/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.25
done

if [[ "\$READY" -ne 1 ]]; then
  kill "\$python_pid" 2>/dev/null || true
  osascript -e 'display alert "ReadAloud non si è avviato" message "Controlla ~/.readaloud/server.log oppure riprova." as critical' >/dev/null 2>&1 || true
  exit 1
fi

open "\${URL}"
export READALOUD_URL="\${URL}"
export READALOUD_PID="\${python_pid}"
export READALOUD_ICON="\${APP_RES}/MenuBarIcon.png"
exec osascript -l JavaScript "\${APP_RES}/menubar.js" >/dev/null 2>&1
EOF
fi

chmod +x "$STAGE_APP/Contents/MacOS/readaloud"
rm -rf "$APP_PATH"
mv "$STAGE_APP" "$APP_PATH"
touch "$APP_PATH"
xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true

LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREG" ]]; then
  "$LSREG" -f "$APP_PATH" >/dev/null 2>&1 || true
fi

echo ""
echo "Installazione completata! Apri 'ReadAloud' dalla cartella Applicazioni."
