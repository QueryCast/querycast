#!/usr/bin/env bash
set -euo pipefail

binary=$(realpath "$1")
port=${SMOKE_PORT:-5416}
restore_port=${SMOKE_RESTORE_PORT:-5417}
accounts_port=${SMOKE_ACCOUNTS_PORT:-5418}
tmp=$(mktemp -d)
touch "$tmp/cookies"  # empty (signed out) until the accounts check
pid=""
restore_pid=""
accounts_pid=""
trap 'kill "${pid:-}" "${restore_pid:-}" "${accounts_pid:-}" 2>/dev/null || true; rm -rf "$tmp" 2>/dev/null || true' EXIT

wait_for_server() {
  local target_port=$1
  local target_pid=$2
  for _ in {1..100}; do
    if curl -fsS "http://127.0.0.1:${target_port}/healthz" >/dev/null 2>&1; then
      return 0
    fi
    kill -0 "$target_pid"
    sleep 0.1
  done
  echo "Server on port ${target_port} did not become ready" >&2
  return 1
}

extract_url() {
  sed -n 's/.*"url":"\([^"]*\)".*/\1/p'
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

upload_file() {
  local base_url=$1
  local report_id=$2
  local file_id=$3
  local file_path=$4
  local file_name=$5
  local mime_type=$6
  local sha size upload_res upload_url
  sha=$(sha256_file "$file_path")
  size=$(wc -c < "$file_path" | tr -d ' ')
  upload_res=$(curl -fsS -b "$tmp/cookies" -X POST "${base_url}/api/blobs/uploads" \
    -H 'content-type: application/json' \
    -d "{\"sha256\":\"${sha}\",\"size\":${size}}")
  upload_url=$(printf '%s' "$upload_res" | extract_url)
  if [ -n "$upload_url" ]; then
    # Relative, unless the server has a base URL.
    case "$upload_url" in /*) upload_url="${base_url}${upload_url}" ;; esac
    curl -fsS -b "$tmp/cookies" -X PUT "$upload_url" --data-binary "@${file_path}" >/dev/null
  fi
  curl -fsS -b "$tmp/cookies" -X PUT "${base_url}/api/reports/${report_id}/files/${file_id}" \
    -H 'content-type: application/json' \
    -d "{\"sha256\":\"${sha}\",\"name\":\"${file_name}\",\"type\":\"${mime_type}\"}" >/dev/null
}

verify_file() {
  local base_url=$1
  local report_id=$2
  local file_id=$3
  local expected_path=$4
  local out_path=$5
  local meta dl_url
  meta=$(curl -fsS "${base_url}/api/reports/${report_id}/files/${file_id}")
  dl_url=$(printf '%s' "$meta" | extract_url)
  [ -n "$dl_url" ]
  curl -fsS "${base_url}${dl_url}" -o "$out_path"
  cmp -s "$expected_path" "$out_path"
}

# The first IPv4 address of this machine that is not loopback or link-local, or nothing. Tries each tool the platforms have.
first_non_loopback_ipv4() {
  {
    hostname -I 2>/dev/null | tr ' ' '\n'
    ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1
    ifconfig 2>/dev/null | awk '/inet /{sub("addr:", "", $2); print $2}'
    ipconfig 2>/dev/null | tr -d '\r' | awk -F': ' '/IPv4/{print $NF}'
  } | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | grep -Ev '^(127\.|169\.254\.|0\.)' | head -n 1
}

# Verify `job gc` removes unreferenced blobs older than 7 days.
"$binary" job gc --data-dir "$tmp/gc-data"
workspace=00000000-0000-7000-8000-000000000000
blob="$tmp/gc-data/blobs/$workspace/$(printf 'a%.0s' {1..64})"
mkdir -p "$(dirname "$blob")"
printf x > "$blob"
touch -t 202001010000 "$blob"  # long ago; `-t` works on GNU, BSD and Git Bash (`-d '8 days ago'` is GNU only)
"$binary" job gc --data-dir "$tmp/gc-data"
test ! -e "$blob"

help_out=$("$binary" --help)
printf '%s\n' "$help_out" | grep -q 'QUERYCAST_PORT'
printf '%s\n' "$help_out" | grep -q 'backup <dir>'

(
  cd "$tmp"
  exec env -u QUERYCAST_HOST -u QUERYCAST_PORT -u PORT -u QUERYCAST_AUTH -u QUERYCAST_BASE_URL \
    -u QUERYCAST_DATA_DIR -u QUERYCAST_DATABASE_URL -u DATABASE_URL \
    "$binary" --port "$port" >server.log 2>&1
) &
pid=$!
wait_for_server "$port" "$pid"
for file in LICENSE.txt third-party-licenses.txt bun-notices.txt; do
  curl -fsS "http://127.0.0.1:$port/$file" -o "$tmp/$file"
done
grep -q 'Apache License' "$tmp/LICENSE.txt"
grep -q 'Apache ECharts' "$tmp/third-party-licenses.txt"
grep -q 'JavaScriptCore' "$tmp/bun-notices.txt"

live_url="http://127.0.0.1:${port}"
curl -fsS "${live_url}/healthz" >/dev/null

# With no host set the server listens on loopback only: it must not answer on the machine's other addresses.
other_ip=$(first_non_loopback_ipv4 || true)
if [ -n "$other_ip" ]; then
  if curl -sS --max-time 3 "http://${other_ip}:${port}/healthz" >/dev/null 2>&1; then
    echo "The default server is reachable on ${other_ip}:${port}, but it must listen on loopback only" >&2
    exit 1
  fi
  echo "Default bind is loopback only (not reachable on ${other_ip})"
else
  echo "Skipping the default-bind check: this machine has no non-loopback IPv4 address"
fi
curl -fsS "${live_url}/" | grep -qi '<!doctype html>'

# Seed a report with a data snapshot and an image while the server is running.
cat > "$tmp/report.json" <<'EOF'
{
  "version": 2,
  "id": "report_smoke_backup",
  "name": "Smoke Backup Report",
  "dataSources": [],
  "pages": [{ "id": "page_1", "name": "Page 1", "widgets": [] }],
  "theme": {
    "id": "clean",
    "name": "Clean",
    "background": "#f5f7fa",
    "surface": "#ffffff",
    "border": "#e2e8f0",
    "text": "#0f172a",
    "mutedText": "#64748b",
    "accent": "#2563eb",
    "positive": "#15803d",
    "negative": "#b91c1c",
    "warning": "#b45309",
    "palette": ["#2563eb"],
    "fontFamily": "sans-serif",
    "radius": 10
  }
}
EOF
curl -fsS -X POST "${live_url}/api/reports" \
  -H 'content-type: application/json' \
  --data-binary "@${tmp}/report.json" >/dev/null

printf 'PAR1-smoke-snapshot-payload' > "$tmp/snapshot.parquet"
printf '\211PNG\r\n\032\nsmoke-image-payload' > "$tmp/logo.png"
upload_file "$live_url" "report_smoke_backup" "ds_smoke" "$tmp/snapshot.parquet" "sales.parquet" "application/vnd.apache.parquet"
upload_file "$live_url" "report_smoke_backup" "img_smoke" "$tmp/logo.png" "logo.png" "image/png"

# Back up while the server is still running.
(
  cd "$tmp"
  env -u QUERYCAST_DATA_DIR -u QUERYCAST_DATABASE_URL -u DATABASE_URL \
    "$binary" backup "$tmp/backup" >/dev/null
)
[ -f "$tmp/backup/querycast.db" ]
[ -d "$tmp/backup/blobs" ]

# Stop the original server, restore into a brand-new empty data dir, and start again.
kill "$pid"
wait "$pid" 2>/dev/null || true
pid=""

restore_out=$(env -u QUERYCAST_DATA_DIR -u QUERYCAST_DATABASE_URL -u DATABASE_URL \
  "$binary" restore "$tmp/backup" --data-dir "$tmp/restored")
printf '%s\n' "$restore_out" | grep -q 'Restored 2 files'

(
  cd "$tmp"
  exec env -u QUERYCAST_HOST -u QUERYCAST_PORT -u PORT -u QUERYCAST_AUTH -u QUERYCAST_BASE_URL \
    -u QUERYCAST_DATA_DIR -u QUERYCAST_DATABASE_URL -u DATABASE_URL \
    "$binary" --port "$restore_port" --data-dir "$tmp/restored" >restore.log 2>&1
) &
restore_pid=$!
wait_for_server "$restore_port" "$restore_pid"

restored_url="http://127.0.0.1:${restore_port}"
curl -fsS "${restored_url}/api/reports" | grep -q 'Smoke Backup Report'
verify_file "$restored_url" "report_smoke_backup" "ds_smoke" "$tmp/snapshot.parquet" "$tmp/restored-snapshot.parquet"
verify_file "$restored_url" "report_smoke_backup" "img_smoke" "$tmp/logo.png" "$tmp/restored-logo.png"

# Accounts: the compiled binary adds an account, its link sets a password, and that password signs in.
accounts_url="http://127.0.0.1:${accounts_port}"
accounts_args=(--port "$accounts_port" --data-dir "$tmp/accounts" --auth accounts --base-url "$accounts_url")
(
  cd "$tmp"
  exec env -u QUERYCAST_HOST -u QUERYCAST_PORT -u PORT -u QUERYCAST_AUTH_SECRET -u QUERYCAST_DATA_DIR \
    -u QUERYCAST_DATABASE_URL -u DATABASE_URL "$binary" "${accounts_args[@]}" >accounts.log 2>&1
) &
accounts_pid=$!
wait_for_server "$accounts_port" "$accounts_pid"
test "$(curl -s -o /dev/null -w '%{http_code}' "${accounts_url}/api/reports")" = 401
link=$("$binary" user add smoke@example.com "${accounts_args[@]}" | grep '/set-password#')
curl -fsS -X POST "${accounts_url}/api/auth/reset-password" -H 'content-type: application/json' \
  -d "{\"token\":\"${link#*#}\",\"newPassword\":\"smoke-password\"}" >/dev/null
curl -fsS -c "$tmp/cookies" -X POST "${accounts_url}/api/auth/sign-in/email" -H 'content-type: application/json' \
  -d '{"email":"smoke@example.com","password":"smoke-password"}' >/dev/null
curl -fsS -b "$tmp/cookies" "${accounts_url}/api/reports" >/dev/null

# A view link: the bundled DuckDB answers from a data snapshot on the server, and the link can't download that snapshot.
# The Parquet file holds region,amount with the rows north,10 and south,32.
base64 -d > "$tmp/sales.parquet" <<'EOF'
UEFSMRUAFTAVMCwVBBUAFQYVBgAAAgAAAAQBBQAAAG5vcnRoBQAAAHNvdXRoFQAVJBUkLBUEFQAVBhUGAAACAAAABAECAAAAMTAC
AAAAMzIVAhk8NQAYDWR1Y2tkYl9zY2hlbWEVBAAVDCUCGAZyZWdpb24lAAAVDCUCGAZhbW91bnQlAAAWBBkcGSwmABwVDBkVABkY
BnJlZ2lvbhUAFgQWUhZSJgg8GAVzb3V0aBgFbm9ydGgWACgFc291dGgYBW5vcnRoEREAGRwVABUAFQIAAAAmABwVDBkVABkYBmFt
b3VudBUAFgQWRhZGJlo8GAIzMhgCMTAWACgCMzIYAjEwEREAGRwVABUAFQIAAAAWmAEWBCYIFpgBACgoRHVja0RCIHZlcnNpb24g
djIuMC4xIChidWlsZCA4ZDc4MTE0ZTkwKRksHAAAHAAAAP4AAABQQVIx
EOF
cat > "$tmp/link-report.json" <<EOF
{
  "version": 3,
  "id": "report_smoke_link",
  "name": "Smoke Link Report",
  "dataSources": [{
    "id": "ds_sales", "name": "Sales", "kind": "csv", "fileName": "sales.csv",
    "fields": [
      { "id": "region", "name": "Region", "sourceName": "region", "type": "text", "role": "dimension" },
      { "id": "amount", "name": "Amount", "sourceName": "amount", "type": "number", "role": "metric" }
    ],
    "snapshot": { "hash": "$(sha256_file "$tmp/sales.parquet")", "rowCount": 2, "createdAt": "2026-01-01T00:00:00.000Z" }
  }],
  "pages": [{ "id": "page_1", "name": "Page 1", "widgets": [{
    "id": "w_total", "type": "scorecard", "dataSourceId": "ds_sales", "layout": { "x": 0, "y": 0, "w": 4, "h": 4 },
    "query": { "dimensions": [], "metrics": [{ "fieldId": "amount", "agg": "sum" }], "filters": [] }, "style": {}
  }] }],
  "theme": {
    "id": "clean", "name": "Clean", "background": "#f5f7fa", "surface": "#ffffff", "border": "#e2e8f0", "text": "#0f172a",
    "mutedText": "#64748b", "accent": "#2563eb", "positive": "#15803d", "negative": "#b91c1c", "warning": "#b45309",
    "palette": ["#2563eb"], "fontFamily": "sans-serif", "radius": 10
  }
}
EOF
curl -fsS -b "$tmp/cookies" -X POST "${accounts_url}/api/reports" -H 'content-type: application/json' \
  --data-binary "@$tmp/link-report.json" >/dev/null
upload_file "$accounts_url" report_smoke_link ds_sales "$tmp/sales.parquet" sales.parquet application/vnd.apache.parquet
share_token=$(curl -fsS -b "$tmp/cookies" -X POST "${accounts_url}/api/reports/report_smoke_link/links" \
  -H 'content-type: application/json' -d '{"label":"Smoke","role":"view"}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
as_viewer=(-H "x-querycast-share-token: $share_token" -H "origin: $accounts_url" -H 'x-requested-with: QueryCast')
answer=$(curl -sS "${as_viewer[@]}" -X POST "${accounts_url}/api/reports/report_smoke_link/live/query" -H 'content-type: application/json' \
  -d '{"kind":"widget","dataSourceId":"ds_sales","sourceRevision":"","widgetId":"w_total","interaction":{"filters":{},"drill":{}}}')
if ! printf '%s' "$answer" | grep -q '"rows":\[\[42\]\]'; then
  echo "The view link's query failed: $answer" >&2
  cat "$tmp/accounts.log" >&2
  exit 1
fi
test "$(curl -s -o /dev/null -w '%{http_code}' "${as_viewer[@]}" "${accounts_url}/api/reports/report_smoke_link/files/ds_sales")" = 404
