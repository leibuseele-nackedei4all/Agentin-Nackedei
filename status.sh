#!/usr/bin/env bash
# Zeigt RAM, VRAM, laufende Modelle und Health-Status.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"
CFG() { python3 -c "import json;print(json.load(open('$DIR/config.json')).get('$1',''))" 2>/dev/null; }
AI_PORT=$(CFG ai_port); [ -z "$AI_PORT" ] && AI_PORT=8080
WEB_PORT=$(CFG web_port); [ -z "$WEB_PORT" ] && WEB_PORT=8090
TP=$(CFG translate_port); [ -z "$TP" ] && TP=8081

echo "=== KI-Chat · lokaler Status ==="
echo
echo "-- Arbeitsspeicher --"
LC_ALL=C free -h
echo
echo "-- GPU --"
if command -v nvidia-smi >/dev/null 2>&1; then
    nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu \
        --format=csv,noheader 2>/dev/null || echo "nvidia-smi nicht verfügbar"
else
    echo "keine NVIDIA-GPU / nvidia-smi nicht installiert"
fi
echo
echo "-- Modell-Ports --"
PORTS="$AI_PORT"
[ -n "$(CFG translate_gguf)" ] && PORTS="$PORTS $TP"
for p in $PORTS; do
    H=$(curl -s --max-time 3 "http://127.0.0.1:$p/health" 2>/dev/null)
    if [ -n "$H" ]; then
        echo "Port $p: $H"
    else
        echo "Port $p: offline"
    fi
done
echo "Web  $WEB_PORT: $(curl -s --max-time 3 "http://127.0.0.1:$WEB_PORT/api/health" 2>/dev/null || echo offline)"
if [ -x "$DIR/tunnel.sh" ]; then
    echo "ngrok: $("$DIR/tunnel.sh" status 2>/dev/null)"
fi
COMFY_URL=$(CFG comfyui_url); [ -z "$COMFY_URL" ] && COMFY_URL="http://127.0.0.1:8188"
COMFY_ON="offline (wird bei Bedarf automatisch gestartet)"
if curl -s --max-time 2 "$COMFY_URL/system_stats" 2>/dev/null | grep -q '"system"'; then
    COMFY_ON="online ($COMFY_URL)"
fi
echo "ComfyUI: $COMFY_ON"
echo
echo "-- Prozesse --"
ps -eo pid,rss,etime,args | grep -E 'llama-server|KI-Chat/server.py|main\.py.*--enable-manager' | grep -v grep | cut -c1-180 || echo "keine KI-Prozesse"
echo
echo "-- Modelle --"
ls -lh models/*.gguf 2>/dev/null | awk '{print $5, $9}'
echo
echo "Start:  ./start.sh              (single, Standard — Text + Bild auf GPU)"
echo "        ./start-cpu.sh          (keine GPU, nur RAM — sehr langsam)"
echo "        KI_PROFILE=cpu ./start.sh   entspricht start-cpu.sh"
echo "Stop:   ./stop.sh"
