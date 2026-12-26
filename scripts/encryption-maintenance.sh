#!/usr/bin/env bash
# 列の暗号化の書き戻し（#297 の design D6）を、保守用の API で残りが 0 になるまで流す。
#
# 使い方（トークンは引数で渡さない。シェルの履歴やプロセスの一覧に残さないため）:
#   bash scripts/encryption-maintenance.sh <base-url> <encrypt|rekey|status|dormant-notify|dormant-purge>   # 端末から貼り付ける（画面には出ない）
#   pbpaste | bash scripts/encryption-maintenance.sh https://example.com status
#
# - <base-url> は https:// だけ（http://localhost・http://127.0.0.1 は除く）。トークンを平文の通信で送らないため
# - トークン（MAINTENANCE_TOKEN）は標準入力から読み、curl には -K -（設定を標準入力から読む）で渡す
# - 1 回に書く件数は環境変数 LIMIT（既定 200、1〜1000）。dormant-* では人数（既定 20、1〜100）
# - dormant-notify・dormant-purge（#299 の段階 6。来なくなった利用者の、暗号化されていない個人のデータを知らせる・消す）は、
#   1 回だけ呼んで結果を出す。続きがあっても繰り返さない
# - dormant-purge は消したら戻せないので、status で確かめた消せる人数（dormant.purgeable）を環境変数 CONFIRM_PURGEABLE に
#   入れる。流すときの人数と違えば、消さずに止める
# - encrypt の前に status を見て、email_hash が NULL のユーザーが残っていれば止める（段階 4 の migration の前の DB。
#   email-hash は段階 4 で外したので、リリース A のコードで流すか DB を作り直す）
# - 1 回の呼び出しで何も進まなければ止め、残りと飛ばした件数を出す
# - Vercel の Deployment Protection が掛かった Preview に流すときは、環境変数 VERCEL_AUTOMATION_BYPASS_SECRET に
#   Protection Bypass for Automation の合言葉を入れる（x-vercel-protection-bypass のヘッダーで、トークンと同じく -K - で渡す）
# - 手順は docs/operations/encryption-keys.md
set -euo pipefail

usage() {
  echo "使い方: bash scripts/encryption-maintenance.sh <base-url> <encrypt|rekey|status|dormant-notify|dormant-purge>（トークンは標準入力）" >&2
  exit 2
}

[ "$#" -eq 2 ] || usage
base="${1%/}"
action="$2"
case "$action" in
  encrypt | rekey | status | dormant-notify | dormant-purge) ;;
  *) usage ;;
esac

if [[ ! "$base" =~ ^https://[^/[:space:]]+(/[^[:space:]]*)?$ ]] &&
  [[ ! "$base" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/[^[:space:]]*)?$ ]]; then
  echo "encryption-maintenance.sh: <base-url> は https:// で始めてください（http は localhost・127.0.0.1 だけ）" >&2
  exit 2
fi

default_limit=200
max_limit=1000
if [[ "$action" = dormant-* ]]; then
  default_limit=20
  max_limit=100
fi
limit="${LIMIT:-$default_limit}"
if [[ ! "$limit" =~ ^[1-9][0-9]{0,3}$ ]] || [ "$limit" -gt "$max_limit" ]; then
  echo "encryption-maintenance.sh: LIMIT は 1〜${max_limit} の整数にしてください" >&2
  exit 2
fi

confirm="${CONFIRM_PURGEABLE:-}"
if [ "$action" = "dormant-purge" ] && [[ ! "$confirm" =~ ^[1-9][0-9]*$ ]]; then
  echo "encryption-maintenance.sh: dormant-purge は消したら戻せません。先に status で dormant.purgeable を確かめ、その人数（1 以上）を CONFIRM_PURGEABLE に入れてください" >&2
  exit 2
fi

if [ -t 0 ]; then
  printf 'MAINTENANCE_TOKEN を貼り付けて Enter（画面には出ません）: ' >&2
  IFS= read -rs token || true
  printf '\n' >&2
else
  IFS= read -r token || true
fi
token="${token//[[:space:]]/}"
# curl の設定の行に入れるので、引用符・バックスラッシュなどを含む値は断る
if [[ ! "$token" =~ ^[A-Za-z0-9._~+/=-]{32,}$ ]]; then
  echo "encryption-maintenance.sh: トークンは 32 文字以上の英数字と ._~+/=- にしてください" >&2
  exit 2
fi

bypass="${VERCEL_AUTOMATION_BYPASS_SECRET:-}"
bypass="${bypass//[[:space:]]/}"
if [ -n "$bypass" ] && [[ ! "$bypass" =~ ^[A-Za-z0-9._~+/=-]{16,}$ ]]; then
  echo "encryption-maintenance.sh: VERCEL_AUTOMATION_BYPASS_SECRET は 16 文字以上の英数字と ._~+/=- にしてください" >&2
  exit 2
fi

url="${base}/api/maintenance/encryption"
response="$(mktemp)"
trap 'rm -f "$response"' EXIT

# 1 回呼ぶ。応答の本文は $response に、HTTP のステータスは標準出力に出す
call() {
  local payload="$1"
  {
    printf 'header = "Authorization: Bearer %s"\n' "$token"
    if [ -n "$bypass" ]; then
      printf 'header = "x-vercel-protection-bypass: %s"\n' "$bypass"
    fi
  } |
    curl -sS --max-time 90 -o "$response" -w '%{http_code}' -X POST \
      -H 'Content-Type: application/json' --data "$payload" -K - "$url"
}

# ステータスを確かめる。200 以外なら理由を出して止める
check_status() {
  local code="$1"
  case "$code" in
    200) return 0 ;;
    401 | 403) echo "encryption-maintenance.sh: HTTP ${code} です。Vercel の Deployment Protection に止められています。VERCEL_AUTOMATION_BYPASS_SECRET を入れて流し直してください（docs/operations/encryption-keys.md）" >&2 ;;
    404) echo "encryption-maintenance.sh: 404 です。トークンが違うか、MAINTENANCE_TOKEN が未設定（32 文字未満）です" >&2 ;;
    409) echo "encryption-maintenance.sh: 断られました: $(json_field message)" >&2 ;;
    400) echo "encryption-maintenance.sh: 要求の形が正しくありません（400）" >&2 ;;
    *) echo "encryption-maintenance.sh: 失敗しました（HTTP ${code}）。サーバーのログを見てください" >&2 ;;
  esac
  exit 1
}

# 応答の JSON から値を 1 つ取り出す（例: remaining、failed.undecryptable）
json_field() {
  node -e '
    const data = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    const value = process.argv[2].split(".").reduce((v, k) => (v == null ? undefined : v[k]), data)
    process.stdout.write(value === undefined ? "" : String(value))
  ' "$response" "$1"
}

if [ "$action" = "status" ]; then
  check_status "$(call '{"action":"status"}')"
  node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")), null, 2))' "$response"
  exit 0
fi

if [ "$action" = "encrypt" ]; then
  check_status "$(call '{"action":"status"}')"
  missing="$(json_field emailHashMissing)"
  if [ "$missing" != "0" ]; then
    echo "encryption-maintenance.sh: email_hash が NULL のユーザーが ${missing:-?} 人います（段階 4 の migration の前の DB です。docs/operations/encryption-keys.md の 4）" >&2
    exit 1
  fi
fi

# 変数に入れてから渡す（macOS の bash 3.2 は、二重引用符の中の $(...) の {a,b} を 2 つの語に広げる）
payload="{\"action\":\"${action}\",\"limit\":${limit}}"

if [[ "$action" = dormant-* ]]; then
  if [ "$action" = "dormant-purge" ]; then
    check_status "$(call '{"action":"status"}')"
    purgeable="$(json_field dormant.purgeable)"
    if [ "$purgeable" != "$confirm" ]; then
      echo "encryption-maintenance.sh: 消せる人数が違うので、消さずに止めます（今 ${purgeable:-?} 人、CONFIRM_PURGEABLE は ${confirm} 人）。status で確かめ直してください" >&2
      exit 1
    fi
  fi
  check_status "$(call "$payload")"
  if [ "$(json_field enabled)" != "true" ]; then
    echo "encryption-maintenance.sh: 何もしませんでした。DORMANT_PERSONAL_DATA_DAYS か DORMANT_PURGE_START が未設定か、正しくありません" >&2
    exit 1
  fi
  failed="$(json_field failed)"
  echo "${action}: 済んだ人数 $(json_field processed) / 失敗 ${failed}"
  if [ "$(json_field more)" = "true" ]; then
    echo "${action}: まだ見ていない人がいます。status で確かめてから、もう一度流してください"
  fi
  if [ "$failed" != "0" ]; then
    echo "encryption-maintenance.sh: 失敗した人がいます。サーバーのログを見て、もう一度流してください" >&2
    exit 1
  fi
  exit 0
fi

total=0
for _ in $(seq 1 100000); do
  check_status "$(call "$payload")"
  processed="$(json_field processed)"
  skipped="$(json_field skipped)"
  remaining="$(json_field remaining)"
  undecryptable="$(json_field failed.undecryptable)"
  if [[ ! "$processed" =~ ^[0-9]+$ ]] || [[ ! "$remaining" =~ ^[0-9]+$ ]]; then
    echo "encryption-maintenance.sh: 応答の形が正しくありません" >&2
    exit 1
  fi
  total=$((total + processed))
  echo "${action}: 書いた ${processed} / 飛ばした ${skipped} / 復号できない ${undecryptable} / 残り ${remaining}"
  if [ "$remaining" = "0" ]; then
    echo "${action}: 終わりました（書いた合計 ${total}）"
    exit 0
  fi
  if [ "$processed" = "0" ]; then
    echo "encryption-maintenance.sh: 進まなくなったので止めます（残り ${remaining}、飛ばした ${skipped}、復号できない ${undecryptable}）。status で確かめてください" >&2
    exit 1
  fi
done
echo "encryption-maintenance.sh: 呼び出しの回数の上限に達しました（残り ${remaining}）" >&2
exit 1
