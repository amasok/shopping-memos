#!/usr/bin/env bash
# migrate_check.sh の確認。一時の git リポジトリで、base..head の差分から true / false が出るかを見る。
set -euo pipefail

check="$(cd "$(dirname "$0")" && pwd)/migrate_check.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

cd "$tmp"
git init -q
git config user.email "test@example.com"
git config user.name "test"
git config commit.gpgsign false

commit() { git add -A && git commit -q -m "$1" && git rev-parse HEAD; }

expect() {
  local want="$1" msg="$2"; shift 2
  local got
  got=$(bash "$check" "$@" 2>/dev/null) || fail "終了コードが 0 ではない: $msg"
  [ "$got" = "$want" ] || fail "$msg: want=$want got=$got"
}

mig="src/infrastructure/db/drizzle/migrations"
mkdir -p "$mig/meta" src/app
echo "create table a();" >"$mig/0000_a.sql"
echo '{"entries":[]}' >"$mig/meta/_journal.json"
echo "export default {}" >drizzle.config.ts
echo "a" >src/app/page.tsx
c0=$(commit "init")

# マイグレーションの変更がない
echo "b" >src/app/page.tsx
c1=$(commit "app only")
expect false "マイグレーションの変更がないのに true" "$c0" "$c1"

# SQL を足した
echo "create table b();" >"$mig/0001_b.sql"
c2=$(commit "add sql")
expect true "SQL を足したのに false" "$c1" "$c2"
# 途中の commit に変更があれば、間にあるものも含めて見る
echo "c" >src/app/page.tsx
c3=$(commit "app after sql")
expect true "base..head の途中の SQL の変更を見落とした" "$c1" "$c3"
expect false "SQL より後だけの差分で true" "$c2" "$c3"

# _journal.json だけを変えた
echo '{"entries":[1]}' >"$mig/meta/_journal.json"
c4=$(commit "journal")
expect true "_journal.json の変更で false" "$c3" "$c4"

# drizzle の設定を変えた
echo "export default { out: 'x' }" >drizzle.config.ts
c5=$(commit "config")
expect true "drizzle.config.ts の変更で false" "$c4" "$c5"

# base が 0000…（新しいブランチの push）
expect true "base が 0000 で false" "0000000000000000000000000000000000000000" "$c5"

# base の commit が無い（取れない）
expect true "base の commit が無いのに false" "1234567890abcdef1234567890abcdef12345678" "$c5"

# base が空・形が違う・オプションに見える
expect true "base が空で false" "" "$c5"
expect true "base が sha の形でないのに false" "--output=x" "$c5"
expect true "head が無いのに false" "$c4"

# base が head の祖先でない（force push など）
git checkout -q -b other "$c0"
echo "d" >src/app/page.tsx
c6=$(commit "diverged")
git checkout -q -
expect true "base が head の祖先でないのに false" "$c6" "$c5"

# base と head が同じ
expect false "base と head が同じで true" "$c5" "$c5"

echo "ok: migrate_check"
