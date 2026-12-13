#!/usr/bin/env bash
set -euo pipefail
trap 'git show HEAD:server/embedded-data.ts > server/embedded-data.ts 2>/dev/null || printf "// Replaced temporarily by scripts/embed-assets.mjs for compiled releases.\nexport type EmbeddedAssetEntry = { raw?: string; gz?: string; br?: string };\nexport default {} as Record<string, EmbeddedAssetEntry>;\n" > server/embedded-data.ts' EXIT
env VITE_GOOGLE_CLIENT_ID= VITE_GOOGLE_API_KEY= VITE_GOOGLE_APP_ID= bun run build --mode release
cp docs/bun-notices.txt dist/bun-notices.txt
node scripts/embed-assets.mjs
bun build --compile --target="$1" server/main.ts --outfile "$2"
