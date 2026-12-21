#!/usr/bin/env bash
# Text so schnell wie möglich: Gemma voll auf die GPU,
# LLaVA/Vision läuft im 30-GB-RAM (CPU, langsam).
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KI_PROFILE=text-gpu exec "$DIR/start.sh" "$@"
