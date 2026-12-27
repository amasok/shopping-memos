#!/usr/bin/env bash
# auth-investigation.sh を壊しにいく確認。curl を差し替え、失敗する応答・壊れた続きの値・大きい日本語の応答・
# 改行の形の違う入力を見る。
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/auth-investigation.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

TOKEN="investigation-token-for-tests-0123456789"
EMAIL="taro@example.com"

# 偽の curl: $tmp/responses の n 行目（「コード 本文」）を返す。本文が「@ファイル名」ならファイルの中身
mkdir -p "$tmp/bin"
cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
dir="$(dirname "$0")/.."
cat >>"$dir/config.log"
n=$(($(cat "$dir/count") + 1))
echo "$n" >"$dir/count"
line="$(sed -n "${n}p" "$dir/responses")"
[ -n "$line" ] || { echo "偽の curl: 応答が足りません" >&2; exit 7; }
body="${line#* }"
if [ "${body:0:1}" = "@" ]; then cat "$dir/${body:1}"; else printf '%s' "$body"; fi
printf '\n%s' "${line%% *}"
STUB
chmod +x "$tmp/bin/curl"

reset() {
  : >"$tmp/config.log"
  echo 0 >"$tmp/count"
  printf '%s\n' "$@" >"$tmp/responses"
}

# run <ロケール>: 流して、終了コードを $code、出力を $out に入れる
run() {
  set +e
  out=$(printf '%s\n' "$TOKEN" "$EMAIL" "${REASON_INPUT-理由}" |
    LC_ALL="${1:-C}" PATH="$tmp/bin:$PATH" bash "$script" https://example.com 2>&1)
  code=$?
  set -e
}
calls() { cat "$tmp/count"; }

E='{"items":[],"nextCursor":null}'
first() { printf '200 {"found":true,"logins":%s,"sessions":%s,"otpEvents":%s,"views":%s,"emailChanges":{"items":[],"nextCursor":null},"recentViews":{"count":0,"lastAt":null}}' "$@"; }
MORE='{"items":[],"nextCursor":"c1~a"}'

# --- 失敗する応答（最初と続きの両方）は、止まって本文を出さない
# 本文が正しい形でも、200 以外なら中身を出さない
LEAK='{"items":[{"at":"2026-12-01","method":"secret-body","ip":"x","userAgent":"x"}],"nextCursor":null}'
ok="$(first "$LEAK" "$E" "$E" "$E")"
for status in 204 301 307 429 502 503 504 000; do
  reset "$status ${ok#200 }"
  run
  [ "$code" -eq 1 ] || fail "HTTP $status で止まらない: $code"
  [[ "$out" != *secret-body* ]] || fail "HTTP $status の本文が出ている"

  reset "$(first "$MORE" "$E" "$E" "$E")" "$status ${ok#200 }"
  run
  [ "$code" -eq 1 ] || fail "続きの HTTP $status で止まらない: $code"
  [ "$(calls)" = "2" ] || fail "続きの失敗のあとも呼んだ: $(calls)"
  [[ "$out" != *secret-body* ]] || fail "続きの HTTP $status の本文が出ている"
done

# --- 接続できない（curl の失敗）
reset ""
run
[ "$code" -eq 1 ] || fail "curl の失敗で止まらない"
[[ "$out" == *"接続できませんでした"* ]] || fail "接続の失敗が出ていない: $out"
[[ "$out" != *"$TOKEN"* && "$out" != *"$EMAIL"* ]] || fail "失敗の出力に値がある"

# --- 壊れた続きの値は、次の要求に使わない
for bad in '1' '{"a":1}' '"a b"' '"a\"\nurl = http://evil.example"' '"$(id)"' '"a\\b"'; do
  # （bash 3.2 は "$( … "{a,b}" … )" の中の波かっこを展開するので、先に変数に入れる）
  logins="{\"items\":[],\"nextCursor\":$bad}"
  reset "$(first "$logins" "$E" "$E" "$E")" "$(first "$E" "$E" "$E" "$E")"
  grep -qF "\"nextCursor\":$bad}," "$tmp/responses" || fail "テストの応答が組み立てられていない: $bad"
  run
  [ "$code" -eq 1 ] || fail "壊れた続きの値で止まらない: $bad"
  [ "$(calls)" = "1" ] || fail "壊れた続きの値で呼んだ: $bad"
done

# --- 続きの応答が壊れていたら止まり、本文を出さない
for bad in 'secret-body' '{"found":false}' '{"found":true,"logins":null}' '{"found":true,"logins":{"items":"secret-body"}}' \
  '{"found":true,"logins":{"items":[null],"nextCursor":null},"x":"secret-body"}'; do
  reset "$(first "$MORE" "$E" "$E" "$E")" "200 $bad"
  run
  [ "$code" -ne 0 ] || fail "壊れた続きの応答で止まらない: $bad"
  [[ "$out" != *secret-body* ]] || fail "壊れた続きの応答の本文が出ている: $bad"
done

# --- 大きい日本語の応答（500 件ずつ）を、C と UTF-8 のロケールで欠けずに出せる
node -e '
  const items = Array.from({ length: 500 }, (_, i) => ({ at: "2026-12-01", method: "passkey", ip: "x", userAgent: "あ😀".repeat(100) + i }))
  process.stdout.write(JSON.stringify({ found: true, logins: { items, nextCursor: null },
    sessions: { items: [], nextCursor: null }, otpEvents: { items: [], nextCursor: null },
    views: { items: [], nextCursor: null }, emailChanges: { items: [], nextCursor: null }, recentViews: { count: 0, lastAt: null } }))
' >"$tmp/big.json"
for locale in C en_US.UTF-8 ja_JP.UTF-8; do
  reset "200 @big.json"
  SECONDS=0
  run "$locale"
  [ "$code" -eq 0 ] || fail "$locale: 大きい応答で失敗: ${out:0:300}"
  [ "$(printf '%s\n' "$out" | grep -c '  passkey  x  ')" = "500" ] || fail "$locale: 件数が違う"
  [ "$SECONDS" -lt 60 ] || fail "$locale: 大きい応答に ${SECONDS} 秒かかった"
done

# --- 理由の改行コード・タブ・シェルの記号は、実行されずにそのまま本文に入る（本物の curl で読み直す）
# shellcheck disable=SC2016
REASON_INPUT=$'a\tb $(echo x) `id` {c,d} * \\n\r'
export REASON_INPUT
reset "$(first "$E" "$E" "$E" "$E")"
run
unset REASON_INPUT
[ "$code" -eq 0 ] || fail "記号の入った理由で失敗: $out"
node -e '
  const server = require("http").createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c)).on("end", () => {
      require("fs").writeFileSync(process.argv[1], body)
      res.end()
      server.close()
    })
  }).listen(0, "127.0.0.1", () => console.log(server.address().port))
  setTimeout(() => process.exit(1), 20000).unref()
' "$tmp/received" >"$tmp/port" &
server=$!
for _ in $(seq 1 100); do
  [ -s "$tmp/port" ] && break
  sleep 0.1
done
curl -q -sS --max-time 10 -K - "http://127.0.0.1:$(cat "$tmp/port")/" <"$tmp/config.log" >/dev/null
wait "$server"
node -e '
  const got = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).reason
  process.exit(got === "a\tb $(echo x) `id` {c,d} * \\n" ? 0 : 1)
' "$tmp/received" || fail "理由が変わって送られた: $(cat "$tmp/received")"

echo "auth-investigation_attack_test.sh: OK"
