#!/usr/bin/env bash
# 本番 DB への migrate が要るかを判定する（CI の migrate-check ジョブから呼ぶ）。
#
# 使い方: bash scripts/migrate_check.sh <base> <head>
#   git の作業ツリーの中で実行する。標準出力に "true"（migrate する）か "false"（しない）を 1 行だけ出す。
#   base は、main への push で CI が最後に成功した commit（migrate が成功したか、要らなくて飛ばした commit）。
#
# base..head の間に、マイグレーションのフォルダか drizzle の設定の変更があれば true。
# 判断がつかないとき（base が空・0000…・取れない・head の祖先でない、diff が失敗した）は、
# 必ず true を出す（fail-safe。流しすぎても、適用済みの分は飛ばされるだけ）。
# 終了コードは常に 0（判定の失敗で CI を止めず、true に倒す）。
set -uo pipefail

MIGRATION_PATHS=(
  "src/infrastructure/db/drizzle/migrations"
  "drizzle.config.ts"
)

needed() {
  if [ -n "${1:-}" ]; then
    printf 'migrate_check: %s\n' "$1" >&2
  fi
  echo "true"
  exit 0
}

base="${1:-}"
head="${2:-}"

[ -n "$base" ] || needed "base がない"
[ -n "$head" ] || needed "head がない"
# 40 桁（SHA-1）か 64 桁（SHA-256）の 16 進だけを受け付ける。オプションに見える値などは判定しない
[[ "$base" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || needed "base が commit の sha の形ではない"
[[ "$head" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || needed "head が commit の sha の形ではない"
[[ "$base" =~ ^0+$ ]] && needed "base が 0000…（新しいブランチ）"

git cat-file -e "${base}^{commit}" 2>/dev/null || needed "base の commit を取れない"
git cat-file -e "${head}^{commit}" 2>/dev/null || needed "head の commit を取れない"
# force push などで base が head の祖先でないと、差分が本番に当たった分を表さない
git merge-base --is-ancestor "$base" "$head" 2>/dev/null || needed "base が head の祖先ではない"

git diff --quiet "$base" "$head" -- "${MIGRATION_PATHS[@]}"
case $? in
  0) echo "false" ;;
  1) needed "マイグレーションの変更がある" ;;
  *) needed "git diff が失敗した" ;;
esac
