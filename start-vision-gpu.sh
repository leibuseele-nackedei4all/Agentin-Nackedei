#!/usr/bin/env bash
# Bilder/Vision so schnell wie möglich: LLaVA voll auf die GPU,
# Gemma/Text läuft im 30-GB-RAM (CPU).
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KI_PROFILE=vision-gpu exec "$DIR/start.sh" "$@"
