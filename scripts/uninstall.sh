#!/usr/bin/env bash
set -euo pipefail

HOME_DIR="${LETTORE_HOME:-$HOME/.lettore-vocale}"
APP_PATH="${LETTORE_APP_PATH:-/Applications/Lettore Vocale.app}"
PORT="${LETTORE_PORT:-8765}"

echo "==> Disinstallazione di Lettore Vocale"

# 1. Ferma il processo se in esecuzione
curl -sf -X POST -H "X-Lettore: 1" --max-time 2 "http://127.0.0.1:${PORT}/api/shutdown" >/dev/null 2>&1 || true
if [[ -f "$HOME_DIR/server.pid" ]]; then
  PID="$(cat "$HOME_DIR/server.pid" || true)"
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
  fi
fi

# 2. Rimuove il bundle .app
if [[ -d "$APP_PATH" ]]; then
  rm -rf "$APP_PATH"
  echo "    Rimossa: $APP_PATH"
fi

# 3. Rimuove ambiente e file temporanei; chiede prima di cancellare la libreria salvata
REMOVE_ALL=0
if [[ "${1:-}" == "--all" ]]; then
  REMOVE_ALL=1
elif [[ -t 0 && -d "$HOME_DIR" ]]; then
  read -r -p "Vuoi eliminare anche i documenti salvati e i segnalibri in $HOME_DIR? [s/N] " ans
  if [[ "$ans" =~ ^[sS]$ ]]; then
    REMOVE_ALL=1
  fi
fi

if [[ "$REMOVE_ALL" -eq 1 ]]; then
  rm -rf "$HOME_DIR"
  echo "    Rimossa l'intera cartella $HOME_DIR"
elif [[ -d "$HOME_DIR" ]]; then
  rm -rf "$HOME_DIR/venv" "$HOME_DIR/src" "$HOME_DIR/audio" "$HOME_DIR/export" "$HOME_DIR/server.log" "$HOME_DIR/server.pid"
  echo "    Rimossi programma e file audio temporanei (libreria conservata in $HOME_DIR/library.db)"
fi

echo "Disinstallazione completata."
