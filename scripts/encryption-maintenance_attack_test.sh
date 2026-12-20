#!/usr/bin/env bash
# encryption-maintenance.sh を壊しにいく確認（URL の偽装・トークンの漏れ・進まないときの停止）。
# curl は偽物（PATH の先頭）。偽の curl は、自分の環境変数・親プロセスの引数（ps）も記録する。
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/encryption-maintenance.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

TOKEN="maintenance-token-for-tests-0123456789"

mkdir -p "$tmp/bin"
cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
dir="$(dirname "$0")/.."
printf '%s\n' "$*" >>"$dir/args.log"
cat >>"$dir/config.log"
env >>"$dir/env.log"
ps -o command= -p "$PPID" >>"$dir/ps.log" 2>/dev/null || true
ps -o command= -p $$ >>"$dir/ps.log" 2>/dev/null || true
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
n=$(($(cat "$dir/count" 2>/dev/null || echo 0) + 1))
echo "$n" >"$dir/count"
line="$(sed -n "${n}p" "$dir/responses")"
[ -n "$line" ] || { echo "偽の curl: 応答が足りません（ネットワークの失敗）" >&2; exit 7; }
printf '%s' "${line#* }" >"$out"
printf '%s' "${line%% *}"
STUB
chmod +x "$tmp/bin/curl"

reset() {
  rm -f "$tmp"/*.log "$tmp/count"
  printf '%s\n' "$@" >"$tmp/responses"
}

run() {
  set +e
  out=$(printf '%s\n' "${TOKEN_INPUT-$TOKEN}" | PATH="$tmp/bin:$PATH" bash "$script" "$@" 2>&1)
  code=$?
  set -e
}

calls() { cat "$tmp/count" 2>/dev/null || echo 0; }

OK_STATUS='200 {"action":"status","emailHashMissing":0,"columns":[]}'

# --- localhost を装ったホストは curl を呼ばずに止まる
for url in \
  "http://localhost@evil.example" \
  "http://localhost:3000@evil.example" \
  "http://127.0.0.1@evil.example" \
  "http://localhost:abc" \
  "http://localhost:" \
  "http://LOCALHOST:3000" \
  "http://localhost.evil.example:3000" \
  "http://localhost-evil.example" \
  "http://127.0.0.1.nip.io" \
  "http://127.0.0.10" \
  "http://[::1]:3000" \
  "http://0.0.0.0:3000" \
  "http://localhost?@evil.example" \
  "http://localhost#@evil.example" \
  "HTTP://localhost:3000" \
  "HTTPS://example.com" \
  "https:/example.com" \
  "https:///path" \
  "https://exa mple.com" \
  "https://example.com/a b" \
  "file:///etc/passwd" \
  "gopher://example.com" \
  "https://example.com
http://evil.example" \
  ""; do
  reset "$OK_STATUS"
  run "$url" status
  [ "$code" -ne 0 ] || fail "通ってはいけない URL が通った: $url"
  [ "$(calls)" = "0" ] || fail "拒否する URL で curl を呼んだ: $url"
done

# --- トークンは ps・環境変数・引数・出力のどこにも出ない（成功・失敗の両方）
for res in "$OK_STATUS" '404 {"token":"x"}' '500 secret-body' '409 {"message":"断り"}'; do
  reset "$res"
  run "https://example.com" status
  for f in args.log env.log ps.log; do
    [ ! -f "$tmp/$f" ] || ! grep -q -- "$TOKEN" "$tmp/$f" || fail "トークンが $f に出ている（応答: ${res%% *}）"
  done
  echo "$out" | grep -q -- "$TOKEN" && fail "トークンが出力に出ている（応答: ${res%% *}）"
done
[ -s "$tmp/ps.log" ] || echo "注意: ps の記録が空（環境によっては取れない）" >&2

# --- 前後の空白・CRLF は落とし、設定の行は 1 行の決まった形になる
reset "$OK_STATUS"
TOKEN_INPUT="  $TOKEN"$'\r' run "https://example.com" status
[ "$code" -eq 0 ] || fail "前後の空白つきのトークンが通らない: $out"
[ "$(wc -l <"$tmp/config.log" | tr -d ' ')" = "1" ] || fail "curl の設定が 1 行でない"
grep -qx "header = \"Authorization: Bearer $TOKEN\"" "$tmp/config.log" || fail "設定の形が違う: $(cat "$tmp/config.log")"

# --- 設定の行に混ぜられる文字を含むトークンは、curl を呼ばずに止まる
for bad in \
  "${TOKEN}\"" \
  "${TOKEN}\\nurl = http://evil.example" \
  "${TOKEN};id" \
  "${TOKEN}\$(id)" \
  "${TOKEN}\`id\`" \
  "${TOKEN}'" \
  "${TOKEN}%0d%0a" \
  "トークン-0123456789-0123456789-0123456789"; do
  reset "$OK_STATUS"
  TOKEN_INPUT="$bad" run "https://example.com" status
  [ "$code" -ne 0 ] || fail "混ぜ物のあるトークンが通った: $bad"
  [ "$(calls)" = "0" ] || fail "混ぜ物のあるトークンで curl を呼んだ: $bad"
done

# --- 標準入力が空（トークンなし）なら止まる
reset "$OK_STATUS"
set +e
out=$(PATH="$tmp/bin:$PATH" bash "$script" https://example.com status </dev/null 2>&1)
code=$?
set -e
[ "$code" -ne 0 ] || fail "標準入力が空なのに通った"
[ "$(calls)" = "0" ] || fail "トークンがないのに curl を呼んだ"

# --- 応答の本文（秘密になりうる値）は、失敗のときに出力しない
for res in '500 {"error":"牛乳-secret@example.com"}' '404 牛乳-secret@example.com' '400 牛乳-secret@example.com'; do
  reset "$res"
  run "https://example.com" rekey
  [ "$code" -eq 1 ] || fail "${res%% *} で止まらない"
  echo "$out" | grep -q "牛乳" && fail "失敗の応答の本文が出ている: $out"
done

# --- curl が失敗（ネットワーク）したら止まり、ループしない
: >"$tmp/responses"
rm -f "$tmp"/*.log "$tmp/count"
run "https://example.com" status
[ "$code" -ne 0 ] || fail "curl が失敗したのに成功扱い"
[ "$(calls)" -le 1 ] || fail "curl の失敗のあとも呼び続けた"

# --- 応答が壊れていたら止まる（JSON でない・数でない・欠けている）
for res in '200 not-json' '200 {}' '200 {"processed":"abc","remaining":1}' '200 {"processed":1,"remaining":"x"}' '200 {"processed":-1,"remaining":1}'; do
  reset "$res" "$res" "$res"
  run "https://example.com" rekey
  [ "$code" -ne 0 ] || fail "壊れた応答で成功扱い: $res"
  [ "$(calls)" -le 1 ] || fail "壊れた応答のあとも呼び続けた: $res"
done

# --- 進まないとき: processed 0・remaining>0 は 1 回で止まる（skipped があっても）
reset "$OK_STATUS" '200 {"processed":0,"skipped":5,"failed":{"undecryptable":0,"invalid":0,"duplicate":0},"remaining":5}' \
  '200 {"processed":0,"skipped":0,"failed":{},"remaining":0}'
run "https://example.com" encrypt
[ "$code" -eq 1 ] || fail "skipped だけで進まないのに止まらない: code=$code $out"
[ "$(calls)" = "2" ] || fail "status と encrypt の 2 回で止まらない: $(calls)"

# --- processed 0・remaining 0 は成功（流す物がなかった）
reset '200 {"processed":0,"skipped":0,"failed":{"undecryptable":0,"invalid":0,"duplicate":0},"remaining":0}'
run "https://example.com" rekey
[ "$code" -eq 0 ] || fail "流す物がないのに失敗: $out"

# --- 途中まで進んで止まったら、ステータスは 1 で、書いた合計は出ない（終わっていない）
reset '200 {"processed":3,"skipped":0,"failed":{"undecryptable":0,"invalid":0,"duplicate":0},"remaining":4}' \
  '200 {"processed":0,"skipped":0,"failed":{"undecryptable":4,"invalid":0,"duplicate":0},"remaining":4}'
run "https://example.com" rekey
[ "$code" -eq 1 ] || fail "途中で進まなくなったのに成功扱い"
echo "$out" | grep -q "終わりました" && fail "終わっていないのに終わりと出た"
[ "$(calls)" = "2" ] || fail "進まなくなった回で止まらない: $(calls)"

# --- encrypt の前の status が壊れていたら、encrypt を流さない
for res in '200 {}' '200 not-json' '404 x'; do
  reset "$res" '200 {"processed":1,"skipped":0,"failed":{},"remaining":0}'
  run "https://example.com" encrypt
  [ "$code" -ne 0 ] || fail "status が壊れているのに encrypt を流した: $res"
  [ "$(calls)" = "1" ] || fail "status が壊れているのに 2 回目を呼んだ: $res"
done

# --- LIMIT の変な値（空白・小数・負・先頭の 0・16 進）
for bad in " 5" "5 " "1.5" "-1" "05" "0x10" "１０"; do
  reset "$OK_STATUS"
  LIMIT="$bad" run "https://example.com" rekey
  [ "$code" -eq 2 ] || fail "LIMIT='$bad' で止まらない(code=${code})"
  [ "$(calls)" = "0" ] || fail "LIMIT='$bad' で curl を呼んだ"
done

echo "encryption-maintenance_attack_test.sh: OK"
