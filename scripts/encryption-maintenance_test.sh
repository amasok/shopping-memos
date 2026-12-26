#!/usr/bin/env bash
# encryption-maintenance.sh の確認。curl を差し替え（PATH の先頭の偽物）、決めた応答を順に返して、
# URL の確かめ・トークンの渡し方・残りが 0 までの繰り返し・進まないときの停止・encrypt の前の確かめを見る。
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/encryption-maintenance.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

TOKEN="maintenance-token-for-tests-0123456789"

# 偽の curl: 引数と標準入力（-K - の設定）を記録し、$tmp/responses の行を順に返す（各行は「コード 本文」）
mkdir -p "$tmp/bin"
cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
dir="$(dirname "$0")/.."
printf '%s\n' "$*" >>"$dir/args.log"
cat >>"$dir/config.log"
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --data) printf '%s\n' "$2" >>"$dir/data.log"; shift 2 ;;
    *) shift ;;
  esac
done
n=$(($(cat "$dir/count" 2>/dev/null || echo 0) + 1))
echo "$n" >"$dir/count"
line="$(sed -n "${n}p" "$dir/responses")"
[ -n "$line" ] || { echo "偽の curl: 応答が足りません" >&2; exit 7; }
printf '%s' "${line#* }" >"$out"
printf '%s' "${line%% *}"
STUB
chmod +x "$tmp/bin/curl"

reset() {
  rm -f "$tmp/args.log" "$tmp/config.log" "$tmp/data.log" "$tmp/count"
  printf '%s\n' "$@" >"$tmp/responses"
}

# 流して、終了コードを $code、出力を $out に入れる
run() {
  set +e
  out=$(printf '%s\n' "${TOKEN_INPUT-$TOKEN}" | PATH="$tmp/bin:$PATH" bash "$script" "$@" 2>&1)
  code=$?
  set -e
}

calls() { cat "$tmp/count" 2>/dev/null || echo 0; }

# --- URL の確かめ: https でなければ（localhost を除く）curl を呼ばずに止まる
for url in "http://example.com" "http://localhost.evil.example" "http://127.0.0.1.evil.example" "ftp://example.com" "example.com" "https://"; do
  reset '200 {}'
  run "$url" status
  [ "$code" -ne 0 ] || fail "https でない URL で止まらない: $url"
  [ "$(calls)" = "0" ] || fail "https でない URL で curl を呼んだ: $url"
done
for url in "https://example.com" "https://example.com/" "http://localhost:3000" "http://127.0.0.1:3100"; do
  reset '200 {"action":"status","emailHashMissing":0,"columns":[]}'
  run "$url" status
  [ "$code" -eq 0 ] || fail "通るはずの URL で止まった: $url: $out"
done

# --- 知らない action・引数の数の誤り
reset '200 {}'
run "https://example.com" drop
[ "$code" -eq 2 ] || fail "知らない action で止まらない"
# 段階 4 で外した email-hash
run "https://example.com" email-hash
[ "$code" -eq 2 ] || fail "外した email-hash で止まらない"
[ "$(calls)" = "0" ] || fail "外した email-hash で API を呼んだ"
run "https://example.com"
[ "$code" -eq 2 ] || fail "引数が足りないのに止まらない"

# --- トークンは curl の引数に置かず、-K - の設定で渡す
reset '200 {"action":"status","emailHashMissing":0,"columns":[]}'
run "https://example.com/" status
[ "$code" -eq 0 ] || fail "status が失敗: $out"
grep -q -- "$TOKEN" "$tmp/args.log" && fail "トークンが curl の引数に出ている"
grep -qx "header = \"Authorization: Bearer $TOKEN\"" "$tmp/config.log" || fail "トークンが -K - の設定で渡っていない"
grep -q -- "-K -" "$tmp/args.log" || fail "-K - を使っていない"
grep -q "https://example.com/api/maintenance/encryption" "$tmp/args.log" || fail "URL が違う（末尾の / を除いていない）"

# --- 合言葉がなければ x-vercel-protection-bypass を送らない。あれば -K - の設定で送り、引数には出さない
grep -q "x-vercel-protection-bypass" "$tmp/config.log" && fail "合言葉がないのに x-vercel-protection-bypass を送った"
BYPASS="bypass-secret-for-tests-0123456789"
reset '200 {"action":"status","emailHashMissing":0,"columns":[]}'
VERCEL_AUTOMATION_BYPASS_SECRET="$BYPASS" run "https://example.com" status
[ "$code" -eq 0 ] || fail "合言葉ありの status が失敗: $out"
grep -q -- "$BYPASS" "$tmp/args.log" && fail "合言葉が curl の引数に出ている"
grep -qx "header = \"x-vercel-protection-bypass: $BYPASS\"" "$tmp/config.log" || fail "合言葉が -K - の設定で渡っていない"
grep -qx "header = \"Authorization: Bearer $TOKEN\"" "$tmp/config.log" || fail "合言葉があるとトークンが渡らない"

# --- 形の誤った合言葉は curl を呼ばずに止まる
for bad in "short" 'with"quote-0123456789' 'with\backslash-0123456789'; do
  reset '200 {}'
  VERCEL_AUTOMATION_BYPASS_SECRET="$bad" run "https://example.com" status
  [ "$code" -eq 2 ] || fail "形の誤った合言葉で止まらない: $bad"
  [ "$(calls)" = "0" ] || fail "形の誤った合言葉で curl を呼んだ: $bad"
done

# --- 401・403 は Deployment Protection の案内を出して止まる
for c in 401 403; do
  reset "$c <html></html>"
  run "https://example.com" status
  [ "$code" -eq 1 ] || fail "HTTP $c で止まらない"
  echo "$out" | grep -q "VERCEL_AUTOMATION_BYPASS_SECRET" || fail "HTTP $c で合言葉の案内が出ていない: $out"
done

# --- 形の誤ったトークン・短いトークンは curl を呼ばずに止まる
for bad in "short" 'with"quote-0123456789-0123456789-0123' 'with\backslash-0123456789-0123456789-01' ""; do
  reset '200 {}'
  TOKEN_INPUT="$bad" run "https://example.com" status
  [ "$code" -ne 0 ] || fail "形の誤ったトークンで止まらない: $bad"
  [ "$(calls)" = "0" ] || fail "形の誤ったトークンで curl を呼んだ: $bad"
done

# --- 残りが 0 になるまで呼ぶ（LIMIT を本文に入れる）
reset \
  '200 {"action":"rekey","processed":2,"skipped":0,"failed":{"undecryptable":0},"remaining":3}' \
  '200 {"action":"rekey","processed":3,"skipped":0,"failed":{"undecryptable":0},"remaining":0}'
LIMIT=2 run "https://example.com" rekey
[ "$code" -eq 0 ] || fail "残りが 0 になったのに失敗: $out"
[ "$(calls)" = "2" ] || fail "呼んだ回数が 2 でない: $(calls)"
grep -qx '{"action":"rekey","limit":2}' "$tmp/data.log" || fail "LIMIT が本文に入っていない: $(cat "$tmp/data.log")"
echo "$out" | grep -q "書いた合計 5" || fail "合計が出ていない: $out"

# --- 1 回で何も進まなければ止め、残りと飛ばした件数を出す
reset '200 {"action":"rekey","processed":0,"skipped":1,"failed":{"undecryptable":2},"remaining":2}' \
  '200 {"action":"rekey","processed":0,"skipped":0,"failed":{"undecryptable":2},"remaining":2}'
run "https://example.com" rekey
[ "$code" -eq 1 ] || fail "進まないのに止まらない"
[ "$(calls)" = "1" ] || fail "進まないのに呼び続けた: $(calls)"
echo "$out" | grep -q "残り 2" || fail "残りが出ていない: $out"
echo "$out" | grep -q "復号できない 2" || fail "復号できない件数が出ていない: $out"

# --- encrypt の前に email_hash が NULL のユーザーが残っていれば止める
reset '200 {"action":"status","emailHashMissing":3,"columns":[]}' '200 {"action":"encrypt","processed":1,"skipped":0,"failed":{},"remaining":0}'
run "https://example.com" encrypt
[ "$code" -eq 1 ] || fail "email_hash が残っているのに encrypt を止めない"
[ "$(calls)" = "1" ] || fail "email_hash が残っているのに encrypt を呼んだ"
echo "$out" | grep -q "email_hash が NULL のユーザーが 3 人" || fail "email_hash が残っていることが出ていない: $out"

reset '200 {"action":"status","emailHashMissing":0,"columns":[]}' \
  '200 {"action":"encrypt","processed":1,"skipped":0,"failed":{"undecryptable":0},"remaining":0}'
run "https://example.com" encrypt
[ "$code" -eq 0 ] || fail "email_hash が 0 なのに encrypt が失敗: $out"
[ "$(sed -n 2p "$tmp/data.log")" = '{"action":"encrypt","limit":200}' ] || fail "既定の LIMIT が 200 でない"

# --- 404・409・500 は理由を出して止まる
for case_ in "404:トークンが違う" "409:断られました" "500:失敗しました" "400:形が正しくありません"; do
  reset "${case_%%:*} {\"error\":\"refused\",\"message\":\"limit が正しくありません\"}"
  run "https://example.com" rekey
  [ "$code" -eq 1 ] || fail "HTTP ${case_%%:*} で止まらない"
  echo "$out" | grep -q "${case_#*:}" || fail "HTTP ${case_%%:*} の理由が出ていない: $out"
done

# --- LIMIT の範囲外は止まる
for bad in 0 1001 abc; do
  reset '200 {}'
  LIMIT="$bad" run "https://example.com" rekey
  [ "$code" -eq 2 ] || fail "LIMIT=$bad で止まらない"
done

# --- dormant-notify・dormant-purge（#299 の段階 6）
dormant_status() { echo "200 {\"action\":\"status\",\"emailHashMissing\":0,\"columns\":[],\"dormant\":{\"enabled\":true,\"purgeable\":$1}}"; }

# 続きがあっても 1 回しか呼ばない。既定の人数は 20
reset '200 {"action":"dormant-notify","enabled":true,"processed":20,"failed":0,"more":true}'
run "https://example.com" dormant-notify
[ "$code" -eq 0 ] || fail "dormant-notify が失敗: $out"
[ "$(calls)" = "1" ] || fail "dormant-notify を繰り返した: $(calls)"
grep -qx '{"action":"dormant-notify","limit":20}' "$tmp/data.log" || fail "dormant-notify の本文が違う: $(cat "$tmp/data.log")"
echo "$out" | grep -q "済んだ人数 20 / 失敗 0" || fail "dormant-notify の人数が出ていない: $out"
echo "$out" | grep -q "まだ見ていない人がいます" || fail "続きがあることが出ていない: $out"

# 失敗した人がいる・期限の設定がないときは、終了コードで分かる
reset '200 {"action":"dormant-notify","enabled":true,"processed":1,"failed":2,"more":false}'
run "https://example.com" dormant-notify
[ "$code" -eq 1 ] || fail "失敗した人がいるのに成功になった"
reset '200 {"action":"dormant-notify","enabled":false,"processed":0,"failed":0,"more":false}'
run "https://example.com" dormant-notify
[ "$code" -eq 1 ] || fail "期限の設定がないのに成功になった"
echo "$out" | grep -q "DORMANT_PERSONAL_DATA_DAYS" || fail "期限の設定がないことが出ていない: $out"

# dormant-purge は、確かめた人数がなければ API を呼ばない
for bad in "" 0 abc -1 "1 2"; do
  reset "$(dormant_status 1)"
  CONFIRM_PURGEABLE="$bad" run "https://example.com" dormant-purge
  [ "$code" -eq 2 ] || fail "CONFIRM_PURGEABLE='$bad' で止まらない"
  [ "$(calls)" = "0" ] || fail "CONFIRM_PURGEABLE='$bad' で API を呼んだ"
done
# 確かめた人数と違えば、消さない
reset "$(dormant_status 3)" '200 {"action":"dormant-purge","enabled":true,"processed":3,"failed":0,"more":false}'
CONFIRM_PURGEABLE=2 run "https://example.com" dormant-purge
[ "$code" -eq 1 ] || fail "人数が違うのに止まらない"
[ "$(calls)" = "1" ] || fail "人数が違うのに dormant-purge を呼んだ"
grep -q "dormant-purge" "$tmp/data.log" && fail "人数が違うのに dormant-purge を送った"
# status に人数がなければ（古いデプロイ）、消さない
reset '200 {"action":"status","emailHashMissing":0,"columns":[]}' '200 {}'
CONFIRM_PURGEABLE=1 run "https://example.com" dormant-purge
[ "$code" -eq 1 ] && [ "$(calls)" = "1" ] || fail "人数が読めないのに dormant-purge を呼んだ"
# 合っていれば、1 回だけ消す
reset "$(dormant_status 3)" '200 {"action":"dormant-purge","enabled":true,"processed":1,"failed":0,"more":true}'
CONFIRM_PURGEABLE=3 LIMIT=1 run "https://example.com" dormant-purge
[ "$code" -eq 0 ] || fail "dormant-purge が失敗: $out"
[ "$(calls)" = "2" ] || fail "dormant-purge を呼んだ回数が違う: $(calls)"
[ "$(sed -n 2p "$tmp/data.log")" = '{"action":"dormant-purge","limit":1}' ] || fail "dormant-purge の本文が違う"

for bad in 0 101; do
  reset '200 {}'
  LIMIT="$bad" run "https://example.com" dormant-notify
  [ "$code" -eq 2 ] || fail "dormant-notify の LIMIT=$bad で止まらない"
done

echo "encryption-maintenance_test.sh: OK"
