#!/usr/bin/env bash
# Beendet Chat-Server + KI-Modell + Übersetzer sauber.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ngrok-Tunnel zuerst schließen (falls aktiv)
if [ -x "$DIR/tunnel.sh" ]; then
    "$DIR/tunnel.sh" stop || true
fi

# Web-Chat-Server über den Port finden (cmdline ist nur 'python3 server.py')
WP=$(python3 -c "import json;print(json.load(open('$DIR/config.json')).get('web_port','8090'))" 2>/dev/null || echo 8090)
AP=$(python3 -c "import json;print(json.load(open('$DIR/config.json')).get('ai_port','8080'))" 2>/dev/null || echo 8080)
TP=$(python3 -c "import json;print(json.load(open('$DIR/config.json')).get('translate_port','8081'))" 2>/dev/null || echo 8081)

kill_pid_hard() {
    local pid="$1" i
    [ -z "$pid" ] && return 0
    kill "$pid" 2>/dev/null || true
    for i in 1 2 3 4 5 6; do
        kill -0 "$pid" 2>/dev/null || return 0
        sleep 0.25
    done
    kill -9 "$pid" 2>/dev/null || true
}

for PORT in "$WP" "$AP" "$TP"; do
    PID=$(ss -ltnp 2>/dev/null | awk -v p=":$PORT\$" '$4 ~ p {print}' | grep -oP 'pid=\K[0-9]+' | head -1)
    if [ -n "$PID" ]; then kill_pid_hard "$PID" && echo "• Port $PORT (pid $PID) gestoppt."; fi
done

# ComfyUI nur stoppen, wenn es lokal läuft und wirklich main.py ist.
COMFY_PORT=$(python3 - <<PY
import json, urllib.parse
try:
    c = json.load(open('$DIR/config.json'))
    u = urllib.parse.urlsplit(c.get('comfyui_url') or 'http://127.0.0.1:8188')
    if (u.hostname or '').lower() in ('127.0.0.1', 'localhost', '::1'):
        print(u.port or 8188)
except Exception:
    pass
PY
)
if [ -n "$COMFY_PORT" ]; then
    CPID=$(ss -ltnp 2>/dev/null | awk -v p=":$COMFY_PORT\$" '$4 ~ p {print}' | grep -oP 'pid=\K[0-9]+' | head -1)
    if [ -n "$CPID" ] && ps -p "$CPID" -o args= 2>/dev/null | grep -q 'ComfyUI\|main\.py'; then
        kill_pid_hard "$CPID"
        echo "• ComfyUI (Port $COMFY_PORT, pid $CPID) gestoppt."
    fi
fi

# Auch hängende/verwaiste eigene Modellprozesse ohne Listener beenden
# (nur echte Prozesse unserer eigenen Binary, keine fremden Programme).
MODEL_BIN="$DIR/$(python3 -c "import json;print(json.load(open('$DIR/config.json')).get('llamafile_bin',''))" 2>/dev/null)"
MODEL_REAL=$(readlink -f "$MODEL_BIN" 2>/dev/null || true)
for PID in $(pgrep -x llama-server 2>/dev/null; pgrep -x llamafile 2>/dev/null); do
    EXE=$(readlink -f "/proc/$PID/exe" 2>/dev/null || true)
    if [ -n "$MODEL_REAL" ] && [ "$EXE" = "$MODEL_REAL" ]; then
        kill_pid_hard "$PID"
        echo "• Verwaister Modellprozess (pid $PID) gestoppt."
    fi
done
pkill -f "llama-server.*llava-v1.5-7b-q4" 2>/dev/null
pkill -9 -f "llama-server.*llava-v1.5-7b-q4" 2>/dev/null
pkill -f "llama-server.*Gemma-4" 2>/dev/null
pkill -9 -f "llama-server.*Gemma-4" 2>/dev/null
pkill -f "Gemma-4.*llamafile" 2>/dev/null
pkill -9 -f "Gemma-4.*llamafile" 2>/dev/null
pkill -f "llamafile --server" 2>/dev/null
pkill -9 -f "llamafile --server" 2>/dev/null
pkill -f "llamafile-0.10.6" 2>/dev/null
pkill -9 -f "llamafile-0.10.6" 2>/dev/null
echo "✔ KI-Chat beendet."
