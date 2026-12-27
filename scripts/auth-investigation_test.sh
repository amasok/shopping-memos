#!/usr/bin/env bash
# auth-investigation.sh の確認。curl を差し替え（PATH の先頭の偽物）、URL の確かめ・トークンと本文の渡し方・
# 応答をファイルに書かないこと・続きの取得・制御文字のエスケープを見る。
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/auth-investigation.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# プロセスの一覧（ps）を見るので、関係のないプロセスの引数とぶつからないよう、実行ごとに変える
run_id="$$-$RANDOM$RANDOM"
TOKEN="investigation-token-for-tests-$run_id"
EMAIL="taro-$run_id@example.com"
REASON="問い合わせ $run_id"' "引用符" と \ と @file'

# 偽の curl: 引数・標準入力（-K - の設定）・環境変数・プロセスの一覧・一時フォルダの中身を記録し、
# $tmp/responses の行を順に返す（各行は「コード 本文」）
mkdir -p "$tmp/bin" "$tmp/tmpdir"
cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
dir="$(dirname "$0")/.."
printf '%s\n' "$*" >>"$dir/args.log"
cat >>"$dir/config.log"
env >>"$dir/env.log"
ps -A -o command= >>"$dir/ps.log" 2>/dev/null || true
ls -A "$TMPDIR" >>"$dir/tmpfiles.log"
n=$(($(cat "$dir/count") + 1))
echo "$n" >"$dir/count"
line="$(sed -n "${n}p" "$dir/responses")"
[ -n "$line" ] || { echo "偽の curl: 応答が足りません" >&2; exit 7; }
printf '%s\n%s' "${line#* }" "${line%% *}"
STUB
chmod +x "$tmp/bin/curl"

reset() {
  local f
  for f in args config env ps tmpfiles; do : >"$tmp/$f.log"; done
  echo 0 >"$tmp/count"
  printf '%s\n' "$@" >"$tmp/responses"
}

# 流して、終了コードを $code、出力を $out に入れる
run() {
  set +e
  out=$(printf '%s\n' "${TOKEN_INPUT-$TOKEN}" "${EMAIL_INPUT-$EMAIL}" "${REASON_INPUT-$REASON}" |
    TMPDIR="$tmp/tmpdir" PATH="$tmp/bin:$PATH" bash "$script" "$@" 2>&1)
  code=$?
  set -e
}

calls() { cat "$tmp/count"; }

# n 番目の要求の本文を、curl の設定の読み方（\" と \\ を戻す）で取り出す
body_of() {
  grep '^data = ' "$tmp/config.log" | sed -n "${1}p" | sed -e 's/^data = "//' -e 's/"$//' -e 's/\\\(["\\]\)/\1/g'
}

EMPTY='{"items":[],"nextCursor":null}'
# 種類ごとの中身（ログイン履歴・セッション・コード・閲覧・アドレスを変えた記録）。5 つ目は省ける
page() {
  printf '200 {"found":true,"logins":%s,"sessions":%s,"otpEvents":%s,"views":%s,"emailChanges":%s,"recentViews":{"count":2,"lastAt":"2026-12-01T00:00:00.000Z"}}' \
    "$1" "$2" "$3" "$4" "${5-$EMPTY}"
}
OK="$(page "$EMPTY" "$EMPTY" "$EMPTY" "$EMPTY")"

# --- URL の確かめ: https でなければ（localhost を除く）curl を呼ばずに止まる
for url in "http://example.com" "http://localhost.evil.example" "http://localhost@evil.example" \
  "http://localhost:3000@evil.example" "ftp://example.com" "example.com" "https://" "https://exa mple.com" ""; do
  reset "$OK"
  run "$url"
  [ "$code" -eq 2 ] || fail "通ってはいけない URL で止まらない: $url"
  [ "$(calls)" = "0" ] || fail "拒否する URL で curl を呼んだ: $url"
done
for url in "https://example.com/" "http://localhost:3000" "http://127.0.0.1:3100"; do
  reset "$OK"
  run "$url"
  [ "$code" -eq 0 ] || fail "通るはずの URL で止まった: $url: $out"
done
run
[ "$code" -eq 2 ] || fail "引数がないのに止まらない"
run "https://example.com" "$EMAIL"
[ "$code" -eq 2 ] || fail "メールアドレスを引数で受け付けた"

# --- トークン・アドレス・理由は、引数・環境変数・プロセスの一覧・一時ファイルに出ず、-K - の設定で渡る
reset "$OK"
export token="exported" email="exported" reason="exported"
run "https://example.com/"
unset token email reason
[ "$code" -eq 0 ] || fail "失敗した: $out"
for f in args env ps; do
  for value in "$TOKEN" "$EMAIL" "問い合わせ $run_id"; do
    ! grep -qF -- "$value" "$tmp/$f.log" || fail "$value が $f に出ている"
  done
done
[ ! -s "$tmp/tmpfiles.log" ] || fail "一時ファイルを作った: $(cat "$tmp/tmpfiles.log")"
grep -q '^-q .*-K - https://example.com/api/maintenance/auth-records$' "$tmp/args.log" || fail "curl の引数が違う: $(cat "$tmp/args.log")"
grep -qxF "header = \"Authorization: Bearer $TOKEN\"" "$tmp/config.log" || fail "トークンが -K - の設定で渡っていない"
[ "$(wc -l <"$tmp/config.log" | tr -d ' ')" = "2" ] || fail "curl の設定が 2 行でない: $(cat "$tmp/config.log")"
[ "$(body_of 1)" = '{"email":"'"$EMAIL"'","reason":"問い合わせ '"$run_id"' \"引用符\" と \\ と @file"}' ] || fail "本文が違う: $(body_of 1)"
echo "$out" | grep -qF -e "$TOKEN" -e "$EMAIL" && fail "トークンかアドレスが出力に出ている"
echo "$out" | grep -q "2 件、最後は 2026-12-01T00:00:00.000Z" || fail "全利用者の閲覧が出ていない: $out"

# --- 本物の curl も、設定の本文を同じ値に読む（手元のサーバーに送る）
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
[ "$(cat "$tmp/received")" = "$(body_of 1)" ] || fail "本物の curl が送った本文が違う: $(cat "$tmp/received")"

# --- 形の誤った入力は curl を呼ばずに止まる
reset "$OK"
for bad in "short" "" "${TOKEN}\"" "${TOKEN}\\nurl = http://evil.example" "トークン-0123456789-0123456789-0123456789"; do
  TOKEN_INPUT="$bad" run "https://example.com"
  [ "$code" -eq 2 ] || fail "形の誤ったトークンで止まらない: $bad"
done
EMAIL_INPUT=" " run "https://example.com"
[ "$code" -eq 2 ] || fail "アドレスがないのに止まらない"
REASON_INPUT="  " run "https://example.com"
[ "$code" -eq 2 ] || fail "理由がないのに止まらない"
[ "$(calls)" = "0" ] || fail "形の誤った入力で curl を呼んだ"

# --- 続きがなくなるまで、種類ごとに取る
login() { printf '{"at":"2026-12-0%s","method":"passkey","ip":"203.0.113.%s","userAgent":"UA"}' "$1" "$1"; }
next() { printf '200 {"found":true,"%s":{"items":[%s],"nextCursor":%s},"recentViews":{"count":0,"lastAt":null}}' "$@"; }
# （bash 3.2 は "$( … "{a,b}" … )" の中の波かっこを展開するので、先に変数に入れる）
first_logins="{\"items\":[$(login 4)],\"nextCursor\":\"c1~a\"}"
reset \
  "$(page "$first_logins" "$EMPTY" "$EMPTY" '{"items":[],"nextCursor":"v1~a"}')" \
  "$(next logins "$(login 3)" '"c2~a"')" \
  "$(next logins "$(login 2)" null)" \
  "$(next views '{"at":"2026-12-01","reason":"前の理由","ip":"198.51.100.1"}' null)"
export first="exported" body="exported" response="exported" cursor="exported"
run "https://example.com"
unset first body response cursor
[ "$code" -eq 0 ] || fail "続きの取得に失敗: $out"
! grep -q '203\.0\.113\.' "$tmp/env.log" || fail "応答が子のプロセスの環境変数に出ている"
[ "$(calls)" = "4" ] || fail "呼んだ回数が 4 でない: $(calls)"
body_of 2 | grep -qF '"section":"logins","cursor":"c1~a"' || fail "2 回目の本文が違う: $(body_of 2)"
body_of 3 | grep -qF '"section":"logins","cursor":"c2~a"' || fail "3 回目の本文が違う: $(body_of 3)"
body_of 4 | grep -qF '"section":"views","cursor":"v1~a"' || fail "4 回目の本文が違う: $(body_of 4)"
[ "$(echo "$out" | grep -o '203\.0\.113\.[0-9]' | tr '\n' ' ')" = "203.0.113.4 203.0.113.3 203.0.113.2 " ] || fail "全部のページが順に出ていない: $out"
[ "$(echo "$out" | grep -c '== ログイン履歴 ==')" = "1" ] || fail "見出しが 1 回でない"
echo "$out" | grep -q "198.51.100.1  前の理由" || fail "過去の閲覧が出ていない: $out"

# --- 続きが進まなければ止まる
reset "$(page '{"items":[],"nextCursor":"c1~a"}' "$EMPTY" "$EMPTY" "$EMPTY")" \
  "$(next logins "" '"c1~a"')" "$(next logins "" '"c1~a"')"
run "https://example.com"
[ "$code" -eq 1 ] || fail "続きが進まないのに止まらない"
[ "$(calls)" = "2" ] || fail "続きが進まないのに呼び続けた: $(calls)"

# --- 制御文字・書字方向の文字はエスケープし、読めない値は印を出す
reset "$(page \
  '{"items":[{"at":"2026-12-01","method":"other","ip":{"unreadable":true},"userAgent":""}],"nextCursor":null}' \
  '{"items":[{"at":"2026-12-01","expiresAt":"2026-12-31","ip":null,"userAgent":"\u001b[2J\u009b31m\r\n偽の行\u202e\u200b\u2028 C:\\x"}],"nextCursor":null}' \
  "$EMPTY" "$EMPTY")"
run "https://example.com"
[ "$code" -eq 0 ] || fail "制御文字の入った応答で失敗: $out"
printf '%s' "$out" | node -e '
  process.exit(/[^\P{C}\n]|[\p{Zl}\p{Zp}]/u.test(require("fs").readFileSync(0, "utf8")) ? 1 : 0)
' || fail "制御文字がそのまま出ている"
echo "$out" | grep -qF '（なし）  \u{1b}[2J\u{9b}31m\u{d}\u{a}偽の行\u{202e}\u{200b}\u{2028} C:\\x' || fail "エスケープの形が違う: $out"
echo "$out" | grep -qF 'other  （読めない）' || fail "読めない値の印が出ていない: $out"

# --- 退会した人の記録にだけ、日時のすぐ後に印を出す（User-Agent に同じ文字があっても、印の場所で見分けられる）
reset "$(page \
  '{"items":[{"at":"2026-12-03","method":"passkey","ip":"203.0.113.3","userAgent":"（退会した人の記録）"},{"at":"2026-12-02","method":"email-otp","ip":"203.0.113.2","userAgent":"UA","departed":true}],"nextCursor":null}' \
  "$EMPTY" "$EMPTY" "$EMPTY")"
run "https://example.com"
[ "$code" -eq 0 ] || fail "退会した人の記録で失敗: $out"
echo "$out" | grep -qxF '2026-12-03  passkey  203.0.113.3  （退会した人の記録）' || fail "今の利用者の記録の形が違う: $out"
echo "$out" | grep -qxF '2026-12-02  （退会した人の記録）  email-otp  203.0.113.2  UA' || fail "退会した人の印が出ていない: $out"

# --- 前にこのアドレスだった人の記録（#462）には、日時のすぐ後に印を出す。退会していれば両方の印を出す
former_logins='{"items":[{"at":"2026-12-04","method":"passkey","ip":"203.0.113.4","userAgent":"（前にこのアドレスだった人の記録）"},{"at":"2026-12-03","method":"passkey","ip":"203.0.113.3","userAgent":"UA","formerAddress":true},{"at":"2026-12-02","method":"email-otp","ip":"203.0.113.2","userAgent":"UA","departed":true,"formerAddress":true}],"nextCursor":null}'
former_sessions='{"items":[{"at":"2026-12-03","expiresAt":"2026-12-31","ip":"203.0.113.3","userAgent":"UA","formerAddress":true}],"nextCursor":null}'
former_views='{"items":[{"at":"2026-12-05","reason":"前の理由","ip":"198.51.100.1","formerAddress":true}],"nextCursor":null}'
former_changes='{"items":[{"at":"2026-12-06","ip":"203.0.113.6","formerAddress":true},{"at":"2026-12-01","ip":"203.0.113.1"}],"nextCursor":null}'
reset "$(page "$former_logins" "$former_sessions" "$EMPTY" "$former_views" "$former_changes")"
run "https://example.com"
[ "$code" -eq 0 ] || fail "前にこのアドレスだった人の記録で失敗: $out"
for line in '2026-12-04  passkey  203.0.113.4  （前にこのアドレスだった人の記録）' \
  '2026-12-03  （前にこのアドレスだった人の記録）  passkey  203.0.113.3  UA' \
  '2026-12-02  （退会した人の記録）  （前にこのアドレスだった人の記録）  email-otp  203.0.113.2  UA' \
  '2026-12-03  （前にこのアドレスだった人の記録）  期限 2026-12-31  203.0.113.3  UA' \
  '2026-12-05  （前にこのアドレスだった人の記録）  198.51.100.1  前の理由' \
  '== アドレスを変えた記録 ==' '2026-12-06  （前にこのアドレスだった人の記録）  203.0.113.6' '2026-12-01  203.0.113.1'; do
  echo "$out" | grep -qxF "$line" || fail "次の行が出ていない: $line: $out"
done

# --- いない利用者・失敗・壊れた応答は、理由を出して止まる。応答の本文は出さない
reset '200 {"found":false}'
run "https://example.com"
[ "$code" -eq 1 ] || fail "いない利用者で止まらない"
echo "$out" | grep -q "見つかりません" || fail "見つからないことが出ていない: $out"
for case_ in "404:トークンが違う" "400:形が正しくありません" "401:Deployment Protection" "500:サーバーのログ"; do
  reset "${case_%%:*} secret-body"
  run "https://example.com"
  [ "$code" -eq 1 ] || fail "HTTP ${case_%%:*} で止まらない"
  echo "$out" | grep -q "${case_#*:}" || fail "HTTP ${case_%%:*} の理由が出ていない: $out"
  echo "$out" | grep -q "secret-body" && fail "失敗の応答の本文が出ている"
done
for bad in 'not-json-secret-body' '{}' '{"found":true}' \
  '{"found":true,"recentViews":{"count":0,"lastAt":null},"x":"secret-body"}' \
  "${OK#200 }secret-body"; do
  reset "200 $bad"
  run "https://example.com"
  [ "$code" -eq 1 ] || fail "壊れた応答で止まらない: $bad"
  echo "$out" | grep -q "secret-body" && fail "壊れた応答の本文が出ている: $out"
done

echo "auth-investigation_test.sh: OK"
