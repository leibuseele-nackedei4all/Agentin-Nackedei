#!/usr/bin/env bash
# Kurzer Text-Benchmark: zeigt Prompt- und Generierungs-Tokens/s.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CFG() { python3 -c "import json;print(json.load(open('$DIR/config.json')).get('$1',''))" 2>/dev/null; }
TP=$(CFG ai_port); [ -z "$TP" ] && TP=8080

if [ "$(curl -s --max-time 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$TP/health")" != "200" ]; then
    echo "❌ KI-Modell läuft nicht auf Port $TP. Erst ./start.sh ausführen."
    exit 1
fi

BODY='{"model":"local","messages":[{"role":"user","content":"Schreibe genau 20 Wörter über Berlin."}],"max_tokens":400,"temperature":0.2,"stream":false,"chat_template_kwargs":{"enable_thinking":false}}'
echo "⏳ Aufwärmen …"
curl -s --max-time 180 "http://127.0.0.1:$TP/v1/chat/completions" \
    -H 'Content-Type: application/json' -d "$BODY" >/dev/null
echo "📊 Messung:"
curl -s --max-time 180 "http://127.0.0.1:$TP/v1/chat/completions" \
    -H 'Content-Type: application/json' -d "$BODY" |
python3 -c '
import json, sys
d = json.load(sys.stdin)
t = d.get("timings") or {}
print("  Prompt:      %6.1f Tokens/s" % t.get("prompt_per_second", 0))
print("  Generierung: %6.1f Tokens/s" % t.get("predicted_per_second", 0))
print("  Antwort:     %s" % ((d.get("choices") or [{}])[0].get("message", {}).get("content") or "").strip()[:120])
'
