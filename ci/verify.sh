#!/usr/bin/env bash
# kiff-verify's run of this commit: the same commands as ci.yml's `test` and `text` jobs, with changelog's unit
# tests, and nothing else. The build holds no secret.
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci && npm run typecheck && npm test && npm run build
python3 -W error -m unittest scripts/test_public_text.py
python3 scripts/public_text.py
python3 -W error -m unittest scripts/test_changelog.py
echo "verified: $(git rev-parse HEAD)"
