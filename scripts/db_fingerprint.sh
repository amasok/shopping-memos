#!/usr/bin/env bash
# DB の接続文字列から「host/DB 名」を取り出し、その SHA-256 (16 進の小文字) を出す (#139)。
# CI の migrate-develop は、DEVELOP_DATABASE_URL から求めた値を、リポジトリの変数
# PRODUCTION_DB_FINGERPRINT (本番の URL から求めた値) と比べて、本番を develop 用に登録していないかを確かめる。
# 本番の接続文字列そのものを production 環境の外のジョブに渡さないため。
#
# 使い方 (URL は引数で渡さない。シェルの履歴やプロセスの一覧に残さないため):
#   bash scripts/db_fingerprint.sh            # 端末から貼り付ける (画面には出ない)
#   pbpaste | bash scripts/db_fingerprint.sh  # クリップボードから読む
#
# 比べるのは host (Neon の -pooler は除く) と DB 名だけ。認証情報・ポート・クエリ文字列の違いは無視する。
set -euo pipefail

if [ "$#" -ne 0 ]; then
  echo "db_fingerprint.sh: URL は引数ではなく標準入力から渡してください" >&2
  exit 2
fi

if [ -t 0 ]; then
  printf 'DB の接続文字列を貼り付けて Enter (画面には出ません): ' >&2
  IFS= read -rs url || true
  printf '\n' >&2
else
  url="$(cat)"
fi

# コピペで紛れた改行や空白は除く (残ると一致せず、本番を指していても通ってしまう)
u="${url//[[:space:]]/}"
if [ -z "$u" ]; then
  echo "db_fingerprint.sh: 接続文字列が空です" >&2
  exit 1
fi
u="${u#*://}"
# クエリ・フラグメントを先に落とす (値の中の @ で host を取り違えない)。認証情報は最後の @ まで
u="${u%%\?*}"
u="${u%%#*}"
u="${u##*@}"
u="$(printf '%s' "$u" | tr '[:upper:]' '[:lower:]')"
host="${u%%/*}"
db=""
[ "$host" != "$u" ] && db="${u#*/}"
db="${db%/}"
host="${host%%:*}"
host="${host/-pooler./.}"
if [ -z "$host" ]; then
  echo "db_fingerprint.sh: 接続文字列から host を取り出せません" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  hash="$(printf '%s/%s' "$host" "$db" | sha256sum)"
else
  hash="$(printf '%s/%s' "$host" "$db" | shasum -a 256)"
fi
printf '%s\n' "${hash%% *}"
