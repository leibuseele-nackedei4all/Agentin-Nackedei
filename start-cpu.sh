#!/usr/bin/env bash
# Modell nur im RAM: keine GPU belegen (z. B. wenn der Rechner
# parallel für Spiele/ComfyUI gebraucht wird).
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KI_PROFILE=cpu exec "$DIR/start.sh" "$@"
