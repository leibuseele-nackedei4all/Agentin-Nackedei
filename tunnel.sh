#!/usr/bin/env bash
# ============================================================
#  ngrok-Tunnel für den lokalen KI-Chat (Nacke*Dei)
#
#  Tunnelt 127.0.0.1:<web_port> auf die statische ngrok-Adresse
#  (Free-Konto: automatische Dev-Domain wie xxx.ngrok-free.dev).
#  Der Tunnel ist per ngrok Traffic Policy passwortgeschützt;
#  Terminal + Beenden sind von außen gesperrt.
#
#  Voraussetzung (einmalig):  ngrok config add-authtoken <TOKEN>
#  Optional eigene Domain:    URL in tunnel/url.txt eintragen
#
#  Nutzung: ./tunnel.sh start|stop|restart|status|url [--quiet]
# ============================================================
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR" || exit 1

QUIET=0
ARGS=()
for arg in "$@"; do
    case "$arg" in
        -q|--quiet) QUIET=1 ;;
        *) ARGS+=("$arg") ;;
    esac
done
set -- "${ARGS[@]}"
CMD="${1:-status}"

say()  { [ "$QUIET" = "1" ] || printf '%s\n' "$*"; }
warn() { [ "$QUIET" = "1" ] || printf '%s\n' "$*" >&2; }

WEB_PORT="$(python3 -c "import json;print(json.load(open('$DIR/config.json')).get('web_port','8090'))" 2>/dev/null || true)"
case "$WEB_PORT" in ''|*[!0-9]*) WEB_PORT=8090 ;; esac

NGROK_BIN="${NGROK_BIN:-}"
if [ -z "$NGROK_BIN" ]; then NGROK_BIN="$(command -v ngrok 2>/dev/null || true)"; fi
[ -n "$NGROK_BIN" ] || NGROK_BIN=/usr/local/bin/ngrok
NGROK_CONFIG="${NGROK_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/ngrok/ngrok.yml}"

POLICY="$DIR/tunnel/traffic-policy.yml"
CUSTOM_URL_FILE="$DIR/tunnel/url.txt"
PIDFILE="$DIR/data/ngrok.pid"
URLFILE="$DIR/data/ngrok-url.txt"
LOGFILE="$DIR/data/ngrok.log"
ERRFILE="$DIR/data/ngrok.stderr"
PUBDIR="/var/www/html/ki-chat"
PUBURLFILE="$PUBDIR/ngrok-url.txt"
LOCAL_API="http://127.0.0.1:4040/api/tunnels"

token_present() {
    if [ -n "${NGROK_AUTHTOKEN:-}" ] && [ "${NGROK_AUTHTOKEN}" != "..." ]; then
        return 0
    fi
    [ -f "$NGROK_CONFIG" ] && \
        grep -Eq '^[[:space:]]*authtoken:[[:space:]]*[^[:space:]#]+' "$NGROK_CONFIG"
}

pid_alive() {
    [ -f "$PIDFILE" ] || return 1
    local pid cmd
    pid="$(tr -dc '0-9' < "$PIDFILE" 2>/dev/null || true)"
    [ -n "$pid" ] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    case "$cmd" in
        *ngrok*) return 0 ;;
        *) return 1 ;;
    esac
}

find_pids() {
    local p cmd
    for p in $(pgrep -x ngrok 2>/dev/null || true); do
        cmd="$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null || true)"
        case "$cmd" in
            *" http $WEB_PORT "*--name=ki-chat*) printf '%s\n' "$p" ;;
            *" http $WEB_PORT "*"--name ki-chat"*) printf '%s\n' "$p" ;;
        esac
    done
}

write_url() {
    local url="${1:-}"
    if [ -n "$url" ]; then
        printf '%s\n' "$url" > "$URLFILE"
    else
        : > "$URLFILE"
    fi
    if [ -d "$PUBDIR" ] && [ -w "$PUBDIR" ]; then
        if [ -n "$url" ]; then
            printf '%s\n' "$url" > "$PUBURLFILE" 2>/dev/null || true
        else
            : > "$PUBURLFILE" 2>/dev/null || true
        fi
        chmod 644 "$PUBURLFILE" 2>/dev/null || true
    fi
}

extract_url() {
    local url=""
    if [ -s "$LOGFILE" ]; then
        url="$(python3 - "$LOGFILE" <<'PY' 2>/dev/null
import json, re, sys
found = []
ngrok_url = re.compile(
    r'https://[A-Za-z0-9][A-Za-z0-9.-]*\.'
    r'(?:ngrok-free\.dev|ngrok-free\.app|ngrok-free\.pizza|ngrok\.app|ngrok\.dev|ngrok\.io)(?::\d+)?'
)
try:
    with open(sys.argv[1], encoding='utf-8', errors='replace') as fh:
        for raw in fh:
            line = raw.strip()
            if not line:
                continue
            obj = None
            try:
                obj = json.loads(line)
            except Exception:
                obj = None
            if isinstance(obj, dict):
                for key in ('url', 'public_url'):
                    val = obj.get(key)
                    if isinstance(val, str) and val.startswith('https://') \
                            and 'localhost' not in val and '127.0.0.1' not in val \
                            and 'dashboard.ngrok' not in val:
                        found.append(val)
                text = str(obj.get('msg') or '') + ' ' + str(obj.get('err') or '')
            else:
                text = line
            found.extend(ngrok_url.findall(text))
            if found:
                break
except FileNotFoundError:
    pass
if found:
    print(found[0])
PY
)"
    fi
    if [ -z "$url" ]; then
        # Fallback: lokale ngrok-Inspektor-API (nur Tunnel mit unserem Port)
        url="$(python3 - "$LOCAL_API" "$WEB_PORT" <<'PY' 2>/dev/null
import json, sys, urllib.request
try:
    with urllib.request.urlopen(sys.argv[1], timeout=1.5) as resp:
        data = json.load(resp)
    port = sys.argv[2]
    for t in data.get('tunnels') or []:
        u = str(t.get('public_url') or '')
        addr = str((t.get('config') or {}).get('addr') or '')
        if u.startswith('https://') and port in addr:
            print(u)
            break
except Exception:
    pass
PY
)"
    fi
    printf '%s' "$url"
}

start_tunnel() {
    if [ ! -x "$NGROK_BIN" ]; then
        warn "⚠ ngrok ist nicht installiert/ausführbar ($NGROK_BIN) – Tunnel übersprungen."
        return 1
    fi
    if pid_alive; then
        local running_url
        running_url="$(head -n 1 "$URLFILE" 2>/dev/null || true)"
        [ -n "$running_url" ] || running_url="$(extract_url)"
        [ -n "$running_url" ] && write_url "$running_url"
        say "✔ ngrok-Tunnel läuft bereits${running_url:+: $running_url}"
        return 0
    fi
    rm -f "$PIDFILE" "$URLFILE"

    if ! token_present; then
        write_url ""
        warn "⚠ ngrok ist noch nicht eingerichtet – Tunnel übersprungen."
        warn "  1) Token holen: https://dashboard.ngrok.com/get-started/your-authtoken"
        warn "  2) Einmalig im Terminal:  ngrok config add-authtoken <DEIN_TOKEN>"
        warn "  3) Danach:  ./tunnel.sh start   (oder ./start.sh erneut ausführen)"
        return 1
    fi
    if [ ! -f "$POLICY" ]; then
        warn "⚠ ngrok Traffic-Policy fehlt: $POLICY – Tunnel übersprungen."
        return 1
    fi
    if ! curl -s --max-time 2 -o /dev/null "http://127.0.0.1:$WEB_PORT/api/health" 2>/dev/null; then
        warn "⚠ Chat-Server läuft nicht auf 127.0.0.1:$WEB_PORT – erst ./start.sh starten."
        return 1
    fi

    local custom_url="" args=() pid url i
    if [ -f "$CUSTOM_URL_FILE" ]; then
        custom_url="$(grep -vE '^[[:space:]]*(#|$)' "$CUSTOM_URL_FILE" | head -n 1 | tr -d '\r' || true)"
    fi
    args=(http "$WEB_PORT" --name=ki-chat
          --traffic-policy-file="$POLICY"
          --log="$LOGFILE" --log-format=json --log-level=info)
    [ -n "$custom_url" ] && args+=(--url "$custom_url")

    : > "$LOGFILE"
    : > "$ERRFILE"
    nohup "$NGROK_BIN" "${args[@]}" > "$ERRFILE" 2>&1 &
    pid=$!
    printf '%s\n' "$pid" > "$PIDFILE"

    url=""
    for i in $(seq 1 120); do
        if ! kill -0 "$pid" 2>/dev/null; then
            wait "$pid" 2>/dev/null || true
            url="$(extract_url)"
            [ -n "$url" ] && break
            warn "❌ ngrok wurde beendet. Letzte Meldung:"
            if [ "$QUIET" != "1" ]; then
                tail -n 6 "$LOGFILE" 2>/dev/null || true
                tail -n 6 "$ERRFILE" 2>/dev/null || true
            fi
            warn "  Häufigste Ursachen: ungültiger Authtoken oder belegte Domain (tunnel/url.txt)."
            rm -f "$PIDFILE"
            write_url ""
            return 1
        fi
        url="$(extract_url)"
        [ -n "$url" ] && break
        sleep 0.25
    done

    if [ -z "$url" ]; then
        warn "❌ ngrok-Tunnel wurde nicht rechtzeitig bereit (30 s)."
        if [ "$QUIET" != "1" ]; then
            tail -n 6 "$LOGFILE" 2>/dev/null || true
            tail -n 6 "$ERRFILE" 2>/dev/null || true
        fi
        stop_tunnel >/dev/null 2>&1 || true
        return 1
    fi

    write_url "$url"
    say "🌍 ngrok-Tunnel läuft: $url"
    say "   Passwortschutz aktiv · Benutzer: nackedei · Passwort in tunnel/traffic-policy.yml"
    return 0
}

stop_tunnel() {
    local stopped=0 pid p pids i
    if pid_alive; then
        pid="$(tr -dc '0-9' < "$PIDFILE" 2>/dev/null || true)"
        if [ -n "$pid" ]; then
            kill "$pid" 2>/dev/null || true
            for i in 1 2 3 4 5 6 7 8 9 10; do
                kill -0 "$pid" 2>/dev/null || break
                sleep 0.2
            done
            if kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
            stopped=1
        fi
    fi
    pids="$(find_pids)"
    for p in $pids; do
        kill "$p" 2>/dev/null || true
        sleep 0.2
        kill -9 "$p" 2>/dev/null || true
        stopped=1
    done
    rm -f "$PIDFILE" "$URLFILE"
    write_url ""
    if [ "$stopped" = "1" ]; then
        say "• ngrok-Tunnel gestoppt."
    fi
    return 0
}

status_tunnel() {
    if pid_alive; then
        local url
        url="$(head -n 1 "$URLFILE" 2>/dev/null || true)"
        [ -n "$url" ] || url="$(extract_url)"
        printf 'läuft · %s\n' "${url:-URL wird ermittelt …}"
    elif token_present; then
        printf 'aus (Start: ./start.sh oder ./tunnel.sh start)\n'
    else
        printf 'aus · Authtoken fehlt (einmalig: ngrok config add-authtoken <TOKEN>)\n'
    fi
}

case "$CMD" in
    start)   start_tunnel ;;
    stop)    stop_tunnel ;;
    restart) stop_tunnel; sleep 0.4; start_tunnel ;;
    status)  status_tunnel ;;
    url)
        if pid_alive; then
            url="$(head -n 1 "$URLFILE" 2>/dev/null || true)"
            [ -n "$url" ] || url="$(extract_url)"
            [ -n "$url" ] && printf '%s\n' "$url"
        fi
        ;;
    *)
        printf 'Nutzung: %s start|stop|restart|status|url [--quiet]\n' "$0" >&2
        exit 2
        ;;
esac
