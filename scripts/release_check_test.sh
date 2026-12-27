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

# 消す・変える SQL を含む migration には印と警告を付ける (止めない)。
mark="要確認"
[[ "$(bash "$check" v1.0.0 "$next")" != *"$mark"* && "$(bash "$check" v1.0.0 "$next")" != *"::warning"* ]] || fail "足すだけの migration に印が付いた"
n=0
while IFS= read -r sql; do
  n=$((n + 1))
  git checkout -q -B sql "$next"
  printf 'ALTER TABLE "a" ADD COLUMN "x" text;--> statement-breakpoint\n%b\n' "$sql" >"$mig/0002_c.sql"
  c=$(commit "sql $n")
  git update-ref refs/remotes/origin/main "$c"
  expect ok "消す・変える SQL: $sql" v1.0.0 "$c" "0002_c.sql\` **$mark"
  expect ok "消す・変える SQL の警告: $sql" v1.0.0 "$c" "::warning title=Destructive migration::承認する前に、1 つ前のリリースのコードが"
  [[ "$(bash "$check" v1.0.0 "$c")" != *"0001_b.sql\` **$mark"* ]] || fail "ほかのファイルにも印が付いた: $sql"
done <<'SQL'
ALTER TABLE "a" DROP COLUMN "y";
drop table a;
ALTER TABLE "a" RENAME TO "b";
TRUNCATE a;
DELETE FROM a;
DELETE\n  FROM a;
ALTER TABLE "a" ALTER COLUMN "y" SET DATA TYPE integer;
SQL
[ "$n" = 7 ] || fail "SQL の例が流れていない: $n"
GITHUB_STEP_SUMMARY="$tmp/summary" bash "$check" v1.0.0 "$c" >/dev/null
for word in "$mark" "1 つ前のリリースのコード"; do
  grep -q "$word" "$tmp/summary" || fail "承認の画面に「$word」が出ない: $(cat "$tmp/summary")"
done

git checkout -q -B sql "$next"
printf -- '-- DROP COLUMN はしない\nALTER TABLE "a" ADD COLUMN "renamed_at" text;\nALTER TABLE "a" ADD COLUMN "drop_count" int;\n' >"$mig/0002_c.sql"
c=$(commit "words")
git update-ref refs/remotes/origin/main "$c"
[[ "$(bash "$check" v1.0.0 "$c")" != *"$mark"* ]] || fail "コメントや列の名前に印が付いた"

# 消した migration のファイルは、当たらないので並べない
git rm -q "$mig/0000_a.sql"
c=$(commit "removed")
git update-ref refs/remotes/origin/main "$c"
[[ "$(bash "$check" v1.0.0 "$c")" != *"0000_a.sql"* ]] || fail "消したファイルが一覧に出た"
git update-ref refs/remotes/origin/main "$next"

# 注釈付きのタグでも、出すのはタグの指すコミット
git tag -a v1.0.0 -m "release" "$next"
GITHUB_OUTPUT="$tmp/output" bash "$check" v1.0.0 v1.0.0 >/dev/null
[ "$(cat "$tmp/output")" = "commit=$next" ] || fail "注釈付きのタグのコミットが違う: $(cat "$tmp/output")"

git update-ref refs/remotes/origin/main "$(git commit-tree -p "$next" -p "$side" -m merge "$next^{tree}")"
git update-ref refs/remotes/origin/production "$next"
expect ng "main にあっても本番から枝分かれ" v1.0.0 "$side" "枝分かれ"
echo "ok: release_check"
