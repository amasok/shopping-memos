#!/usr/bin/env bash
# 不正ログインの調査（#306 の design D7）: 1 人の利用者の認証の記録を、調査用の API から取って画面に出す。
#
# 使い方（トークン・メールアドレス・理由は引数で渡さない。シェルの履歴やプロセスの一覧に残さないため）:
#   bash scripts/auth-investigation.sh <base-url>   # 端末で、聞かれた順に入れる（トークンは画面に出ない）
#   標準入力から渡すときは、1 行目にトークン（AUTH_INVESTIGATION_TOKEN）、2 行目にメールアドレス、3 行目に理由
#
# - <base-url> は https:// だけ（http://localhost・http://127.0.0.1 は除く）
# - トークンと本文は、curl に -K -（設定を標準入力から読む）で渡す。応答はパイプで受け、ファイルに書かない。
#   ヒアドキュメントと <<< は、bash が一時ファイルに書くことがあるので使わない
# - 500 件を超える種類は、続きがなくなるまで取る。続きの要求も、閲覧として記録される
# - 表示の前に、制御文字と見えない文字をエスケープする（User-Agent と理由は、他人が決められる文字列のため）
# - 手順は docs/operations/auth-investigation.md
set -euo pipefail
# 同じ名前の環境変数があっても、値を子のプロセスの環境に出さない
unset token email reason response status body first cursor previous entry

die() {
  echo "auth-investigation.sh: $1" >&2
  exit "${2:-1}"
}

if [ "$#" -ne 1 ]; then
  echo "使い方: bash scripts/auth-investigation.sh <base-url>（トークン・メールアドレス・理由は標準入力）" >&2
  exit 2
fi
base="${1%/}"
if [[ ! "$base" =~ ^https://[^/[:space:]]+(/[^[:space:]]*)?$ ]] &&
  [[ ! "$base" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/[^[:space:]]*)?$ ]]; then
  die "<base-url> は https:// で始めてください（http は localhost・127.0.0.1 だけ）" 2
fi
url="${base}/api/maintenance/auth-records"

if [ -t 0 ]; then
  printf 'AUTH_INVESTIGATION_TOKEN を貼り付けて Enter（画面には出ません）: ' >&2
  IFS= read -rs token || true
  printf '\n調べる利用者のメールアドレス: ' >&2
  IFS= read -r email || true
  printf '理由（200 文字まで。閲覧の記録に残る）: ' >&2
  IFS= read -r reason || true
else
  IFS= read -r token || true
  IFS= read -r email || true
  IFS= read -r reason || true
fi
token="${token//[[:space:]]/}"
email="${email//[[:space:]]/}"
reason="${reason%$'\r'}"
# curl の設定の行に入れるので、引用符・バックスラッシュなどを含む値は断る
[[ "$token" =~ ^[A-Za-z0-9._~+/=-]{32,}$ ]] || die "トークンは 32 文字以上の英数字と ._~+/=- にしてください" 2
[ -n "$email" ] || die "メールアドレスがありません" 2
[[ "$reason" =~ [^[:space:]] ]] || die "理由がありません" 2

# 本文の JSON を作り、curl の設定の行にする（引用符とバックスラッシュをエスケープする）。値は標準入力から読む
config() {
  printf 'header = "Authorization: Bearer %s"\n' "$token"
  printf '%s\n' "$email" "$reason" "$1" "$2" | node -e '
    const [email, reason, section, cursor] = require("fs").readFileSync(0, "utf8").split("\n")
    const body = JSON.stringify({ email, reason, ...(section && { section, cursor }) })
    process.stdout.write(`data = "${body.replace(/[\\"]/g, "\\$&")}"\n`)
  '
}

# 1 回呼び、応答の本文を $body に入れる。200 以外なら理由を出して止める（応答の本文は出さない）
# -q は ~/.curlrc を読まない（trace などで中身がファイルに出ないように）。先頭に置く
call() {
  local response status
  response="$(config "$1" "$2" | curl -q -sS --max-time 90 -w '\n%{http_code}' -X POST \
    -H 'Content-Type: application/json' -K - "$url")" || die "接続できませんでした"
  status="${response: -3}"
  body="${response:0:${#response}-4}"
  case "$status" in
    200) ;;
    400) die "要求の形が正しくありません（400）。メールアドレスと理由（200 文字まで）を確かめてください" ;;
    401 | 403) die "HTTP ${status} です。Vercel の Deployment Protection に止められています（調査用の API は Production だけで使います）" ;;
    404) die "404 です。トークンが違うか、AUTH_INVESTIGATION_TOKEN が未設定・32 文字未満・MAINTENANCE_TOKEN と同じ値です" ;;
    *) die "失敗しました（HTTP ${status}）。サーバーのログを見てください" ;;
  esac
}

# $body の中の 1 つの種類を画面に出す。見出しは最初のページだけ
show() {
  printf '%s' "$body" | node -e '
    const [section, title, first] = process.argv.slice(1)
    // 制御文字・書字方向や幅のない文字・行区切り・割り当てのない文字を、見える形にする
    const safe = (v) => v.replace(/\\|[\p{C}\p{Zl}\p{Zp}]/gu, (c) =>
      c === "\\" ? "\\\\" : `\\u{${c.codePointAt(0).toString(16)}}`)
    const text = (v) => (v === null ? "（なし）" : typeof v === "string" ? safe(v) : v?.unreadable === true ? "（読めない）" : "（不明）")
    // 印は、他人が決められる User-Agent より前に置く（User-Agent に同じ文字を入れても見分けられる）
    const marks = (r) => [
      ...(r.departed === true ? ["（退会した人の記録）"] : []),
      ...(r.formerAddress === true ? ["（前にこのアドレスだった人の記録）"] : []),
    ]
    const columns = {
      logins: (r) => [text(r.at), ...marks(r), text(r.method), text(r.ip), text(r.userAgent)],
      sessions: (r) => [text(r.at), ...marks(r), `期限 ${text(r.expiresAt)}`, text(r.ip), text(r.userAgent)],
      otpEvents: (r) => [text(r.at), text(r.kind), text(r.ip)],
      views: (r) => [text(r.at), ...marks(r), text(r.ip), text(r.reason)],
      emailChanges: (r) => [text(r.at), ...marks(r), text(r.ip)],
    }
    let page
    try {
      page = JSON.parse(require("fs").readFileSync(0, "utf8"))[section]
      if (!Array.isArray(page.items)) throw new Error()
    } catch {
      console.error("auth-investigation.sh: 応答の形が正しくありません")
      process.exit(1)
    }
    if (first === "first") {
      console.log(`\n== ${title} ==`)
      if (page.items.length === 0) console.log("（ありません）")
    }
    for (const row of page.items) console.log(columns[section](row).join("  "))
  ' "$1" "$2" "$3"
}

# $body の中の 1 つの種類の nextCursor（なければ空）
next_cursor() {
  printf '%s' "$body" | node -e '
    const cursor = JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]].nextCursor
    if (typeof cursor === "string" && /^[0-9A-Za-z:.~_-]+$/.test(cursor)) process.stdout.write(cursor)
    else if (cursor !== null) process.exit(1)
  ' "$1" || die "応答の形が正しくありません"
}

# 全利用者の直近 30 日の閲覧（この閲覧を除く）。いない利用者なら、ここで止める
summary() {
  printf '%s' "$body" | node -e '
    let data
    try {
      data = JSON.parse(require("fs").readFileSync(0, "utf8"))
    } catch {}
    if (data?.found === false) {
      console.error("auth-investigation.sh: その利用者は見つかりません（閲覧も記録していません）")
      process.exit(1)
    }
    const { count, lastAt } = data?.recentViews ?? {}
    const validDate = lastAt === null || (typeof lastAt === "string" && /^[0-9TZ:.-]+$/.test(lastAt))
    if (data?.found !== true || !Number.isInteger(count) || !validDate) {
      console.error("auth-investigation.sh: 応答の形が正しくありません")
      process.exit(1)
    }
    console.log("日時はすべて UTC です")
    console.log(`全利用者の直近 30 日の閲覧（今回を除く）: ${count} 件${lastAt ? `、最後は ${lastAt}` : ""}`)
  '
}

# 1 つの種類を、続きがなくなるまで出す。$1 は種類、$2 は見出し
print_section() {
  local cursor previous=""
  show "$1" "$2" first
  cursor="$(next_cursor "$1")"
  while [ -n "$cursor" ]; do
    [ "$cursor" != "$previous" ] || die "続きが進まなくなったので止めます"
    previous="$cursor"
    call "$1" "$cursor"
    show "$1" "$2" next
    cursor="$(next_cursor "$1")"
  done
}

call "" ""
first="$body"
summary
for entry in "logins:ログイン履歴" "sessions:今のセッション" "otpEvents:コードの送信と照合・パスキーの登録" "views:過去の閲覧" "emailChanges:アドレスを変えた記録"; do
  body="$first"
  print_section "${entry%%:*}" "${entry#*:}"
done
