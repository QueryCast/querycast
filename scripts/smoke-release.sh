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

# The bundled DuckDB reads uploaded files and answers a view link from them, and the link can't download the data.
# Both files hold region,amount with the rows north,10 and south,32. Excel is read by a second process of the same binary.
printf 'region,amount\nnorth,10\nsouth,32\n' > "$tmp/sales.csv"
base64 -d > "$tmp/sales.xlsx" <<'EOF'
UEsDBBQAAAAIAAAAIVxbma6u5QAAAAsCAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbK2RvVLDMBCEX0WjNhOdk4KCsZ0i0AYKXuCQz7HG+hudEszbIzuBggnQ
UN1Iu3vfalTvJmfFmRKb4Bu5UZXctfXLeyQWRfHcyCHneA/AeiCHrEIkX5Q+JIe5HNMRIuoRjwTbqroDHXwmn9d53iHb+oF6PNksHqdyfaEksizF/mKcWY3E
GK3RmIsOZ999o6yvBFWSi4cHE3lVDBJuEmblZ8A191SenUxH4hlTPqArLpgsvIU0voYwqt+X3GgZ+t5o6oI+uRJRHBNhxwNRdlYtUzk0fvU3fzEzLGPzz0W+
9n/2gOW72w9QSwMEFAAAAAgAAAAhXHQ+DyqUAAAAAwEAAAsAAABfcmVscy8ucmVsc43PPQ7CMAwF4KtEPkDdMjCgpF1YWBEXCMH9UZs4cgKU25ORIgZGPz99
lnW3+kU9SNLEwUBT1dC1+kyLzSVI4xSTKo2QDIw5xwNiciN5myqOFMqmZ/E2l1EGjNbNdiDc1fUe5dOAralONwPSgLq8Iv0jc99Pjo7s7p5C/nHgq1FkKwNl
A+uCT5b5yjxXBQVsNW7ea99QSwMEFAAAAAgAAAAhXPsZvD2eAAAA9gAAAA8AAAB4bC93b3JrYm9vay54bWyNjzkSgzAMRa/i0QEwpEjBGNOkSZ0TOCBiD95G
cpbjxwOhT6Xlj97XV+MnePFCYpfiAF3TwqjVO9F6T2kVVYw8gC0l91LyZDEYblLGWJUlUTCljvSQnAnNzBaxBC9PbXuWwbgIO6GnfxhpWdyElzQ9A8ayQwi9
KfU1ti4zaLU58K+KaAIOcDMeGcS2us41BAjqXW2oA6mVPG7kEUt/AVBLAwQUAAAACAAAACFc7befwpgAAAAEAQAAGgAAAHhsL19yZWxzL3dvcmtib29rLnht
bC5yZWxzjc87DsIwDAbgq0Q+QN0yMKCmXVhYKy4QBbep2jxkh9ftiRgQlRiYLP+2Pstt//CruhHLHIOGpqqh79qBVpNLIG5OospGEA0u53RAFOvIG6liolAm
Y2Rvcml5wmTsYibCXV3vkb8N2JrqdNHADajzM9E/chzH2dIx2qunkH8cwHvkRRxRLqjhibKGTyT4Lk1VVMCuxc1/3QtQSwMEFAAAAAgAAAAhXEnYHJfFAAAA
rAEAABgAAAB4bC93b3Jrc2hlZXRzL3NoZWV0MS54bWx1kUEOgyAQRa9COEAHNemiQUyb3qAnIJYqqYAZRu3xi6YxbaM7+JP/3gRk9XIdGw1GG3zJs4PglZJT
wGdsjSGWpj6WvCXqTwCxbo3T8RB649PkEdBpSldsIPZo9H0puQ5yIY7gtPVcySW7atJKYpgYJktK6/lwzjijklvfWW9uhCm3UUlSaJq0jwRSEuYE6k/jstfQ
LgyefhuQfKs0X6X5DsIHpHbLOVdHlQkJ4wa4WMHFDjiGYRtcLOAi/wPD15PB+hfqDVBLAQIUAxQAAAAIAAAAIVxbma6u5QAAAAsCAAATAAAAAAAAAAAAAACA
AQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAgAAAAhXHQ+DyqUAAAAAwEAAAsAAAAAAAAAAAAAAIABFgEAAF9yZWxzLy5yZWxzUEsBAhQDFAAA
AAgAAAAhXPsZvD2eAAAA9gAAAA8AAAAAAAAAAAAAAIAB0wEAAHhsL3dvcmtib29rLnhtbFBLAQIUAxQAAAAIAAAAIVztt5/CmAAAAAQBAAAaAAAAAAAAAAAA
AACAAZ4CAAB4bC9fcmVscy93b3JrYm9vay54bWwucmVsc1BLAQIUAxQAAAAIAAAAIVxJ2ByXxQAAAKwBAAAYAAAAAAAAAAAAAACAAW4DAAB4bC93b3Jrc2hl
ZXRzL3NoZWV0MS54bWxQSwUGAAAAAAUABQBFAQAAaQQAAAAA
EOF
same_origin=(-H "origin: $accounts_url" -H 'x-requested-with: QueryCast')
# Uploads a file and prints the hash of the data snapshot the server made of it.
upload_source() {
  local answer
  answer=$(curl -sS -b "$tmp/cookies" "${same_origin[@]}" -X POST --data-binary "@$tmp/$2" \
    "${accounts_url}/api/reports/report_smoke_link/sources/$1/upload?name=$2" | tail -n 1)
  if ! printf '%s' "$answer" | grep -q '"done":true'; then
    echo "Uploading $2 failed: $answer" >&2
    cat "$tmp/accounts.log" >&2
    return 1
  fi
  printf '%s' "$answer" | sed -n 's/.*"hash":"\([^"]*\)".*/\1/p'
}
# The report with these sources and widgets, as JSON.
link_report() {
  cat <<EOF
{
  "version": 3, "id": "report_smoke_link", "name": "Smoke Link Report", "dataSources": [$1],
  "pages": [{ "id": "page_1", "name": "Page 1", "widgets": [$2] }],
  "theme": {
    "id": "clean", "name": "Clean", "background": "#f5f7fa", "surface": "#ffffff", "border": "#e2e8f0", "text": "#0f172a",
    "mutedText": "#64748b", "accent": "#2563eb", "positive": "#15803d", "negative": "#b91c1c", "warning": "#b45309",
    "palette": ["#2563eb"], "fontFamily": "sans-serif", "radius": 10
  }
}
EOF
}
source_json() {
  cat <<EOF
{
  "id": "$1", "name": "$2", "kind": "csv", "fileName": "$2",
  "fields": [
    { "id": "region", "name": "Region", "sourceName": "region", "type": "text", "role": "dimension" },
    { "id": "amount", "name": "Amount", "sourceName": "amount", "type": "number", "role": "metric" }
  ],
  "snapshot": { "hash": "$3", "rowCount": 2, "createdAt": "2026-01-01T00:00:00.000Z" }
}
EOF
}
widget_json() {
  cat <<EOF
{
  "id": "total_$1", "type": "scorecard", "dataSourceId": "$1", "layout": { "x": 0, "y": 0, "w": 4, "h": 4 },
  "query": { "dimensions": [], "metrics": [{ "fieldId": "amount", "agg": "sum" }], "filters": [] }, "style": {}
}
EOF
}
revision=$(link_report "" "" | curl -fsS -b "$tmp/cookies" -X POST "${accounts_url}/api/reports" -H 'content-type: application/json' \
  --data-binary @- | sed -n 's/.*"rev":\([0-9]*\).*/\1/p')
csv_hash=$(upload_source ds_csv sales.csv)
excel_hash=$(upload_source ds_excel sales.xlsx)
link_report "$(source_json ds_csv sales.csv "$csv_hash"), $(source_json ds_excel sales.xlsx "$excel_hash")" \
  "$(widget_json ds_csv), $(widget_json ds_excel)" |
  curl -fsS -b "$tmp/cookies" -X PUT "${accounts_url}/api/reports/report_smoke_link?baseRev=${revision}" \
    -H 'content-type: application/json' --data-binary @- >/dev/null
share_token=$(curl -fsS -b "$tmp/cookies" -X POST "${accounts_url}/api/reports/report_smoke_link/links" \
  -H 'content-type: application/json' -d '{"label":"Smoke","role":"view"}' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
as_viewer=(-H "x-querycast-share-token: $share_token" "${same_origin[@]}")
for source in ds_csv ds_excel; do
  answer=$(curl -sS "${as_viewer[@]}" -X POST "${accounts_url}/api/reports/report_smoke_link/live/query" -H 'content-type: application/json' \
    -d "{\"kind\":\"widget\",\"dataSourceId\":\"${source}\",\"sourceRevision\":\"\",\"widgetId\":\"total_${source}\",\"interaction\":{\"filters\":{},\"drill\":{}}}")
  if ! printf '%s' "$answer" | grep -q '"rows":\[\[42\]\]'; then
    echo "The view link's query on ${source} failed: $answer" >&2
    cat "$tmp/accounts.log" >&2
    exit 1
  fi
  test "$(curl -s -o /dev/null -w '%{http_code}' "${as_viewer[@]}" "${accounts_url}/api/reports/report_smoke_link/files/${source}")" = 404
done
