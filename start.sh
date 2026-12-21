#!/usr/bin/env bash
# ============================================================
#  KI-Chat (Nacke*Dei) — lokale Workspace-Version
#  Koppelt automatisch: 30-GB-RAM + 6-GB-VRAM (Hybrid-Auto-Fit)
#
#  Profile (Umgebungsvariable KI_PROFILE):
#    single     = ein multimodales Gemma-Modell (Text + Bild) auf der GPU  ← Standard
#    cpu        = dasselbe Modell im RAM (GPU schonen / kein Vulkan)
#
#  Die alten Profile hybrid / vision-gpu / text-gpu gibt es nicht mehr:
#  seit dem Wechsel auf EIN multimodales Modell sind sie bedeutungslos und
#  werden automatisch wie "single" behandelt.
#
#  Beispiel:  KI_PROFILE=cpu ./start.sh
# ============================================================
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"
mkdir -p data/sessions data/notizen data/audio

# ---- Hardware automatisch erkennen und koppeln -------------------------
PROFILE="${KI_PROFILE:-single}"
TOTAL_RAM_MB=$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || true)
GPU_NAME=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1)
VRAM_MB=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -1)
PCORES=$(lscpu -p=CORE,SOCKET 2>/dev/null | grep -v '^#' | sort -u | wc -l)
[ "${PCORES:-0}" -ge 1 ] 2>/dev/null || PCORES=$(nproc 2>/dev/null || echo 4)
NPROC="$PCORES"
echo "🧠 Hardware: ${TOTAL_RAM_MB:-?} MB RAM · ${VRAM_MB:-0} MB VRAM (${GPU_NAME:-keine NVIDIA-GPU}) · ${PCORES} CPU-Kerne"
case "$PROFILE" in
    hybrid|vision-gpu|text-gpu|balanced)
        echo "ℹ Profil '$PROFILE' ist veraltet (es gibt nur noch ein Modell) — nutze 'single'."
        PROFILE="single"
        echo "⚙ Profil: single — ein multimodales Gemma-Modell (Text + Bild) auf der GPU."
        VISION_NGL=""
        VISION_FIT_TARGET="${KI_SINGLE_FIT_MB:-256}"
        TEXT_MODE="off"
        ;;
    cpu)
        echo "⚙ Profil: cpu — Modell im RAM (keine GPU)."
        VISION_NGL="0"
        VISION_FIT_TARGET=""
        TEXT_MODE="off"
        ;;
    single)
        # Ein einziges multimodales Modell (Gemma-4 mit mmproj) übernimmt
        # Text UND Bild. Kein zweiter Server, kein VRAM-Streit.
        echo "⚙ Profil: single — ein multimodales Gemma-Modell (Text + Bild) auf der GPU."
        VISION_NGL=""
        VISION_FIT_TARGET="${KI_SINGLE_FIT_MB:-256}"
        TEXT_MODE="off"
        ;;
    *)
        echo "⚠ Unbekanntes Profil '$PROFILE' — nutze single."
        PROFILE="single"
        VISION_NGL=""
        VISION_FIT_TARGET="${KI_SINGLE_FIT_MB:-256}"
        TEXT_MODE="off"
        ;;
esac

# ---- 0a) Iriun Webcam-Empfänger (Handy als Live-Kamera)
#       Nur starten, wenn ein Display vorhanden ist und der Empfänger
#       nicht bereits läuft. Die eigentliche Verbindung kommt vom Handy.
if command -v iriunwebcam >/dev/null 2>&1 && [ -n "${DISPLAY:-}" ] \
        && ! pgrep -x iriunwebcam >/dev/null 2>&1; then
    nohup iriunwebcam > "$DIR/data/iriun.log" 2>&1 &
    echo "✔ Iriun Webcam gestartet — Handy-App öffnen und im WLAN verbinden."
fi

# ---- 0b) Iriun-Mikrofon: snd-aloop + PipeWire/PulseAudio-Quelle prüfen
if command -v iriunwebcam >/dev/null 2>&1; then
    if ! lsmod 2>/dev/null | grep -q '^snd_aloop[[:space:]]'; then
        echo "ℹ Iriun-Mikrofon noch nicht aktiv: einmalig 'sudo modprobe snd-aloop' ausführen."
        echo "  Meldet modprobe 'No such device', ist der feste Kartenindex 3 belegt"
        echo "  (siehe README: /etc/modprobe.d/iriunwebcam-options.conf anpassen)."
    elif command -v pactl >/dev/null 2>&1 \
            && ! pactl list short sources 2>/dev/null | grep -qi 'iriun'; then
        # Iriun schreibt auf Loopback-Gerät 1, aufgenommen wird von Gerät 0.
        if pactl load-module module-alsa-source device=hw:Loopback,0,0 \
                source_properties=device.description=Iriun-Mikrofon >/dev/null 2>&1; then
            echo "✔ Iriun-Mikrofon als Audioquelle geladen (hw:Loopback,0,0)."
        else
            echo "ℹ snd-aloop ist geladen, aber die Iriun-Audioquelle ließ sich nicht anlegen."
            echo "  Manuell: pactl load-module module-alsa-source device=hw:Loopback,0,0 source_properties=device.description=Iriun-Mikrofon"
        fi
    fi
fi

CFG() { python3 -c "import json;print(json.load(open('$DIR/config.json')).get('$1',''))"; }
AI_PORT=$(CFG ai_port); [ -z "$AI_PORT" ] && AI_PORT=8080
WEB_PORT=$(CFG web_port); [ -z "$WEB_PORT" ] && WEB_PORT=8090
TP=$(CFG translate_port); [ -z "$TP" ] && TP=8081
# Sicherheitsnetz: ohne zweites Modell (translate_gguf leer) gibt es keinen
# Text-Server — egal welches Profil angefordert wurde.
[ -z "$(CFG translate_gguf)" ] && TEXT_MODE="off"

# ---- 0) Alte/fremde Instanzen auf unseren Ports beenden ---------------
#        Läuft bereits eine Instanz aus DIESEM Ordner, wird sie weiterbenutzt.
#        Eine alte USB-Stick-Instanz (anderer Pfad) wird beendet, damit nicht
#        versehentlich die Stick-Modelle statt der Workspace-Modelle laufen.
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

own_model_pids() {
    local bin real pid exe
    bin="$DIR/$(CFG llamafile_bin)"
    real=$(readlink -f "$bin" 2>/dev/null || printf '%s' "$bin")
    for pid in $(pgrep -x llama-server 2>/dev/null; pgrep -x llamafile 2>/dev/null); do
        exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
        if [ -n "$exe" ] && [ "$exe" = "$real" ]; then echo "$pid"; fi
    done
}

stop_foreign_port() {
    local port="$1" pid cmd
    pid=$(ss -ltnp 2>/dev/null | awk -v p=":$port\$" '$4 ~ p {print}' | grep -oP 'pid=\K[0-9]+' | head -1)
    [ -z "$pid" ] && return 0
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
    case "$cmd" in
        *"$DIR"*) return 0 ;;
    esac
    echo "ℹ Port $port ist von einer anderen KI-Chat-Instanz belegt (pid $pid) — beende sie."
    kill_pid_hard "$pid"
}
stop_foreign_port "$AI_PORT"
stop_foreign_port "$TP"

# Verwaiste eigene Modellprozesse (z. B. hängende Doppelstarts ohne Listener)
# beenden, damit sie keinen VRAM für ComfyUI blockieren.
AI_LISTENER_PID=$(ss -ltnp 2>/dev/null | awk -v p=":$AI_PORT\$" '$4 ~ p {print}' | grep -oP 'pid=\K[0-9]+' | head -1)
for _pid in $(own_model_pids); do
    if [ "$_pid" != "$AI_LISTENER_PID" ]; then
        echo "🧹 Verwaisten Modellprozess (pid $_pid) beenden — VRAM freigeben."
        kill_pid_hard "$_pid"
    fi
done

# ---- 0) Chat-Webserver dieses Ordners neu starten ---------------------
pkill -f "KI-Chat/server.py" 2>/dev/null || true
AI_STATUS=$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$AI_PORT/health" 2>/dev/null)

# ---- Pfade immer setzen (auch wenn der Server schon läuft — der
#      Übersetzer-Start unten braucht $BIN!)
BIN="$DIR/$(CFG llamafile_bin)"
GGUF="$DIR/$(CFG gguf)"
MMPROJ="$DIR/$(CFG mmproj)"

# ---- 1) KI-Modell (Text + Bild) starten
# Ein belegter Port mit noch nicht antwortendem Modell wird erst abgewartet
# (z. B. während einer laufenden Antwort) — niemals einen zweiten Prozess
# auf denselben Port starten. Hängt der Prozess wirklich, sauber neu starten.
if [ -n "$AI_LISTENER_PID" ] && [ "$AI_STATUS" != "200" ] && [ "$AI_STATUS" != "503" ]; then
    echo "⌛ Vorhandenes KI-Modell antwortet noch nicht — warte kurz …"
    for _i in $(seq 1 20); do
        sleep 1
        AI_STATUS=$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$AI_PORT/health" 2>/dev/null)
        if [ "$AI_STATUS" = "200" ] || [ "$AI_STATUS" = "503" ]; then break; fi
    done
    if [ "$AI_STATUS" != "200" ] && [ "$AI_STATUS" != "503" ]; then
        echo "⚠ Vorhandenes KI-Modell hängt (Port $AI_PORT, pid $AI_LISTENER_PID) — Neustart."
        kill_pid_hard "$AI_LISTENER_PID"
        AI_STATUS="000"
    fi
fi
if [ "$AI_STATUS" = "200" ] || [ "$AI_STATUS" = "503" ]; then
    echo "✔ KI-Modell läuft bereits auf Port $AI_PORT."
else
    CTX=$(CFG ctx); [ -z "$CTX" ] && CTX=2048
    TPL_FILE="$DIR/vicuna-v15.jinja"
    # Chat-Template: LLaVA braucht die beiliegende Vicuna-Vorlage. Ein
    # multimodales Gemma-Modell bringt sein eigenes Template im GGUF mit und
    # erwartet stattdessen --jinja (laut Modellkarte).
    case "$GGUF" in
        *Gemma*|*gemma*) TPL_ARGS=(--jinja) ;;
        *)               TPL_ARGS=(--chat-template-file "$TPL_FILE") ;;
    esac
    if [ ! -x "$BIN" ] || [ ! -f "$GGUF" ]; then
        echo "❌ Modell oder llama-server unter '$DIR' nicht gefunden. config.json prüfen.."
        exit 1
    fi
    echo "⏳ KI-Modell wird gestartet (beim ersten Mal dauert das 1–5 Minuten)…"

    # Vulkan-Treiber automatisch wählen (NVIDIA > AMD > System-Standard)
    for ICD in /usr/share/vulkan/icd.d/nvidia_icd.json \
               /usr/share/vulkan/icd.d/nvidia_icd.x86_64.json \
               /usr/share/vulkan/icd.d/radeon_icd.x86_64.json; do
        if [ -f "$ICD" ]; then VK_ICD_FILENAMES="$ICD"; break; fi
    done
    export VK_ICD_FILENAMES   # leer = Loader-Standard (kein Vulkan → CPU-Fallback)

    case "$BIN" in
        *llama-server*)
            # llama.cpp-Server: GPU-Layer werden automatisch ans freie VRAM
            # angepasst ("auto-fit" von b12110).  -np 1 = nur ein Slot → halber
            # -np 1 = ein Slot, damit Modell + mmproj + Kontext auf eine
            # 6-GB-Karte passen.  Bei VRAM-Mangel startet der Warteloop unten
            # automatisch neu auf der CPU (langsamer, aber stabil).
            start_ai() {
                local ngl="${1:-$VISION_NGL}" extra=()
                [ -n "$ngl" ] && extra+=(-ngl "$ngl")
                [ -n "${VISION_FIT_TARGET:-}" ] && extra+=(--fit-target "$VISION_FIT_TARGET")
                nohup "$BIN" "${TPL_ARGS[@]}" \
                    -m "$GGUF" --mmproj "$MMPROJ" \
                    -fa auto -c "$CTX" -np 1 "${extra[@]}" \
                    --host 127.0.0.1 --port "$AI_PORT" \
                    > "$DIR/data/ai.log" 2>&1 &
            }
            start_ai "$VISION_NGL"
            AI_CAN_FALLBACK=1
            ;;
        *)
            # alte llamafile-Binaries verstehen --gpu neon
            GPU=$(CFG gpu); [ -z "$GPU" ] && GPU=auto
            nohup "$BIN" --server \
                -m "$GGUF" --mmproj "$MMPROJ" \
                "${TPL_ARGS[@]}" \
                --gpu "$GPU" -c "$CTX" \
                --host 127.0.0.1 --port "$AI_PORT" \
                > "$DIR/data/ai.log" 2>&1 &
            ;;
    esac
fi

# Auf Modell warten (Status beachten: 200 = bereit, 503 = lädt noch)
echo "⌛ Warte auf KI-Modell …"
AI_CPU_FALLBACK=0
for i in $(seq 1 600); do
    C=$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$AI_PORT/health" 2>/dev/null)
    if [ "$C" = "200" ]; then echo "✔ KI-Modell bereit."; break; fi
    if [ "$C" = "000" ]; then
        if [ "$AI_STATUS" = "200" ]; then echo "❌ KI-Modell-Prozess starb zwischenzeitlich. data/ai.log prüfen."; break; fi
    fi
    # VRAM-Mangel erkannt? → einmalig auf CPU-Fallback umschalten
    if [ "${AI_CAN_FALLBACK:-0}" = "1" ] && [ "$AI_CPU_FALLBACK" = "0" ] \
            && [ "$i" -ge 10 ] && [ "$i" -le 200 ]; then
        if grep -qicE "failed to allocate|out of (device )?memory|vkAllocateMemory|llama_model_load: error|failed to load model" "$DIR/data/ai.log" 2>/dev/null; then
            AI_CPU_FALLBACK=1
            echo "⚠ Zu wenig freies VRAM (6-GB-Karte?) — Modell startet auf der CPU (deutlich langsamer) …"
            for _fp in $(pgrep -f "llama-server.*--port $AI_PORT" 2>/dev/null || true); do
                kill_pid_hard "$_fp"
            done
            sleep 1
            VISION_FIT_TARGET=""
            start_ai 0
            continue
        fi
    fi
    sleep 1
done

# ---- 1b) Übersetzer-Modell (Deutscher Fallback für Bildantworten)
TP=$(CFG translate_port); [ -z "$TP" ] && TP=8081
TG_GGUF="$DIR/$(CFG translate_gguf)"
if [ "$TEXT_MODE" = "off" ]; then
    echo "✔ Ein-Modell-Betrieb: kein zweiter Text-Server nötig."
elif [ -f "$TG_GGUF" ] && [ -x "$BIN" ]; then
    TSTATUS=$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$TP/health" 2>/dev/null)
    if [ ! "$TSTATUS" = "200" ]; then
        case "$TEXT_MODE" in
            hybrid|gpu)
                TEXT_CTX="${KI_TEXT_GPU_CTX:-4096}"
                if [ "$TEXT_MODE" = "hybrid" ]; then
                    echo "⏳ Text-Modell (Gemma-4) im Hybrid-Modus (VRAM + RAM) starten …"
                    # Kein -ngl => Auto-Fit. --fit-target lässt nur einen kleinen
                    # Rest frei, damit Text UND Vision gleichzeitig im VRAM leben.
                    TEXT_ARGS=(-m "$TG_GGUF" -c "$TEXT_CTX" -fa auto -np 1
                               --threads "$NPROC" --threads-batch "$NPROC"
                               -ctk q8_0 -ctv q8_0 --load-mode none
                               --fit-target "${KI_TEXT_FIT_MB:-384}")
                else
                    echo "⏳ Text-Modell (Gemma-4) auf GPU starten (Auto-Fit, Kontext $TEXT_CTX) …"
                    TEXT_ARGS=(-m "$TG_GGUF" -c "$TEXT_CTX" -fa auto -np 1
                               --threads "$NPROC" --threads-batch "$NPROC"
                               -ctk q8_0 -ctv q8_0)
                fi
                ;;
            *)
                TEXT_CTX=$(CFG text_ctx); [ -z "$TEXT_CTX" ] && TEXT_CTX=8192
                echo "⏳ Text-Modell (Gemma-4) im RAM starten ($NPROC physische Kerne) …"
                # -ngl 0 = kein VRAM belegen; --load-mode none
                # lädt das Modell komplett in den 30-GB-RAM statt es von der
                # Platte zu mmappen.
                TEXT_ARGS=(-m "$TG_GGUF" -ngl 0 -c "$TEXT_CTX" -fa off -np 1
                           --threads "$NPROC" --threads-batch "$NPROC"
                           --load-mode none)
                ;;
        esac
        nohup "$BIN" "${TEXT_ARGS[@]}" \
            --host 127.0.0.1 --port "$TP" \
            > "$DIR/data/translate.log" 2>&1 &
        # Kurz warten (damit erste Bildantworten schon übersetzt werden können)
        for i in $(seq 1 45); do
            TSTATUS=$(curl -s --max-time 1 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$TP/health" 2>/dev/null)
            [ "$TSTATUS" = "200" ] && break
            sleep 1
        done
        if [ "$TSTATUS" = "200" ]; then echo "✔ Text-/Übersetzer-Modell bereit (Port $TP)."; else echo "… Text-Modell lädt noch (im Hintergrund weiter)."; fi
    else
        echo "✔ Text-/Übersetzer-Modell läuft bereits auf Port $TP."
    fi
fi

# ---- 2) Stimmen-Paket (edge-tts) sicherstellen — nur bei Erstnutzung nötig
python3 - <<PY
import os, sys, subprocess, shutil
d = os.path.join(os.environ["DIR"], "pylibs") if "DIR" in os.environ else os.path.join("$DIR", "pylibs")
sys.path.insert(0, d)
try:
    import edge_tts
    print("✔ Stimmen-Paket (edge-tts) bereit.")
except Exception:
    print("… installiere edge-tts (einmalig, braucht Internet) …")
    try:
        r = subprocess.run([sys.executable, "-m", "pip", "install", "--target", d, "edge-tts"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=300)
        if r.returncode == 0:
            print("✔ edge-tts installiert (kostenlose deutsche Tanja-Stimme).")
        else:
            print("⚠ edge-tts konnte nicht installiert werden — espeak-ng wird als Fallback benutzt.")
    except Exception as e:
        print("⚠ edge-tts nicht installierbar:", e, "— Fallback: espeak-ng")
PY

# ---- 3) Chat-Webapp starten
export DIR
BROWSER_URL="http://127.0.0.1:$WEB_PORT"
if curl -s --max-time 2 "$BROWSER_URL" >/dev/null 2>&1; then
    echo "✔ Chat-Webapp läuft bereits auf $BROWSER_URL"
else
    echo "⏳ Chat-Server starten …"
    nohup python3 "$DIR/server.py" > "$DIR/data/server.log" 2>&1 &
    for i in $(seq 1 60); do
        curl -s --max-time 1 "$BROWSER_URL" >/dev/null 2>&1 && break
        sleep 1
    done
fi

# ---- 4) ngrok-Tunnel (öffentlicher Zugriff, sobald Authtoken gesetzt ist)
PUBLIC_URL=""
if [ "${KI_NO_TUNNEL:-0}" != "1" ] && [ -x "$DIR/tunnel.sh" ]; then
    "$DIR/tunnel.sh" start || true
    if [ -s "$DIR/data/ngrok-url.txt" ]; then
        PUBLIC_URL="$(head -n 1 "$DIR/data/ngrok-url.txt")"
    fi
fi

# ---- 5) Browser öffnen
if command -v xdg-open >/dev/null 2>&1; then
    nohup xdg-open "$BROWSER_URL" >/dev/null 2>&1 &
fi

echo ""
echo "✅ KI-Chat ist bereit: $BROWSER_URL"
if [ -n "$PUBLIC_URL" ]; then
    echo "   Von unterwegs (ngrok):             $PUBLIC_URL"
    echo "   Zugang geschützt · Benutzer: nackedei · Passwort in tunnel/traffic-policy.yml"
else
    echo "   ngrok-Tunnel:                      aus (nicht aktiv – siehe Hinweis oben)"
fi
echo "   Profil: $PROFILE  ·  RAM: ${TOTAL_RAM_MB:-?} MB  ·  VRAM: ${VRAM_MB:-0} MB"
echo "   Modelle liegen jetzt intern unter: $DIR/models"
echo "   Unterhaltungen liegen unter:       $DIR/data/sessions"
echo "   Zum Beenden: ./stop.sh"
