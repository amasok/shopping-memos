#!/usr/bin/env bash
# release_check.sh の確認。一時の git リポジトリで、タグとコミットの組を見る。
set -euo pipefail

check="$(cd "$(dirname "$0")" && pwd)/release_check.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
unset GITHUB_STEP_SUMMARY GITHUB_OUTPUT

mkdir "$tmp/repo"
cd "$tmp/repo"
git init -q
git config user.email "test@example.com"
git config user.name "test"
git config commit.gpgsign false
git config tag.gpgsign false
commit() { git add . && git commit -q --allow-empty -m "$1" && git rev-parse HEAD; }

# expect <ok|ng> <説明> <タグ> <コミット> [出力に含む文字]
expect() {
  local got=ok out
  out="$(bash "$check" "$3" "$4" 2>&1)" || got=ng
  [ "$got" = "$1" ] || fail "$2: want=$1 got=$got ($out)"
  [[ "$out" == *"${5:-}"* ]] || fail "$2: 「${5:-}」が出ない ($out)"
}

mig=src/infrastructure/db/drizzle/migrations
mkdir -p "$mig"
echo "a" >"$mig/0000_a.sql"
old=$(commit old)
live=$(commit live)
echo "b" >"$mig/0001_b.sql"
next=$(commit next)
git checkout -q -b side "$live"
side=$(commit side)
git update-ref refs/remotes/origin/main "$next"

expect ng "production がない" v1.0.0 "$next" "production ブランチがありません"
git update-ref refs/remotes/origin/production "$live"

expect ok "main の新しいコミット" v1.0.0 "$next" "0001_b.sql"
expect ok "同じコミットの出し直し" v1.0.0 "$live" "なし"
expect ng "本番より古いコミット" v1.0.0 "$old" "より前"
expect ng "main にないコミット" v1.0.0 "$side" "main に入っていません"
for t in 1.0.0 v1.0 v01.0.0 v1.0.0-rc1 'v1.0.0;id' v1.0.0.1; do
  expect ng "タグの形: $t" "$t" "$next" "vX.Y.Z"
done

# 注釈付きのタグでも、出すのはタグの指すコミット
git tag -a v1.0.0 -m "release" "$next"
GITHUB_OUTPUT="$tmp/output" bash "$check" v1.0.0 v1.0.0 >/dev/null
[ "$(cat "$tmp/output")" = "commit=$next" ] || fail "注釈付きのタグのコミットが違う: $(cat "$tmp/output")"

git update-ref refs/remotes/origin/main "$(git commit-tree -p "$next" -p "$side" -m merge "$next^{tree}")"
git update-ref refs/remotes/origin/production "$next"
expect ng "main にあっても本番から枝分かれ" v1.0.0 "$side" "枝分かれ"
echo "ok: release_check"
