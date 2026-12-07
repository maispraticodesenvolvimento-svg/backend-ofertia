#!/usr/bin/env bash
set -euo pipefail

backend_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
frontend_dir="$(cd "$backend_dir/../ofertia" && pwd)"
flutter_bin="${FLUTTER_BIN:-flutter}"
api_url="${API_BASE_URL:-http://localhost:3000}"

if [[ ! -f "$backend_dir/.env" ]]; then
  echo 'Falta backend-ofertia/.env.' >&2
  exit 1
fi
if ! command -v "$flutter_bin" >/dev/null 2>&1 && [[ ! -f "$flutter_bin" ]]; then
  echo 'Flutter não encontrado. Configure FLUTTER_BIN com o caminho do executável.' >&2
  exit 1
fi

if [[ ! -d "$backend_dir/node_modules" ]]; then
  (cd "$backend_dir" && npm ci)
fi
(cd "$frontend_dir" && "$flutter_bin" pub get)

(cd "$backend_dir" && npm run dev) &
backend_pid=$!
trap 'kill "$backend_pid" 2>/dev/null || true' EXIT
(cd "$frontend_dir" && "$flutter_bin" run -d chrome "--dart-define=API_BASE_URL=$api_url")
