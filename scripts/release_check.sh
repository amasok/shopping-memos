#!/usr/bin/env bash
# リリースのタグを確かめる (#460。.github/workflows/release.yml から呼ぶ)。
#   release_check.sh <タグの名前> <コミット>
# - タグが vX.Y.Z の形
# - コミットが origin/main に入っている
# - origin/production (いま本番に出ているコミット) から前に進む (古いタグの出し直しや、枝分かれは止める)
# 通ったら、出すコミットを GITHUB_OUTPUT に、今回当たる migration の一覧を GITHUB_STEP_SUMMARY に書く (承認する人が見るため)。
# 消す・変える SQL を含む migration には印を付けて警告する (止めない。docs/operations/release.md)。
set -euo pipefail

[ $# -eq 2 ] || { echo "usage: release_check.sh <tag> <commit>" >&2; exit 2; }
tag="$1"
commit="$(git rev-parse --verify "$2^{commit}")"

die() { printf '::error title=Cannot release::%s\n' "$*"; exit 1; }

[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die "タグは vX.Y.Z の形にしてください"
git merge-base --is-ancestor "$commit" refs/remotes/origin/main || die "タグのコミットが main に入っていません"
git rev-parse -q --verify refs/remotes/origin/production >/dev/null || die "production ブランチがありません"
git merge-base --is-ancestor refs/remotes/origin/production "$commit" || die "いま本番に出ているコミットより前か、枝分かれしたコミットです。戻すときは main で revert して、新しいタグを付けてください"

# removes <ファイル>: 消す・変える SQL を含むか。行頭の -- のコメントは除き、改行をまたぐ文も見つける。
removes() {
  git show "$commit:$1" | sed -E 's/^[[:space:]]*--.*//' | tr '\n' ' ' |
    grep -iE '(^|[^[:alnum:]_])(DROP|RENAME|TRUNCATE|DELETE[[:space:]]+FROM|SET[[:space:]]+DATA[[:space:]]+TYPE)([^[:alnum:]_]|$)' >/dev/null
}

files="$(git -c core.quotePath=false diff --name-only --diff-filter=d refs/remotes/origin/production "$commit" -- 'src/infrastructure/db/drizzle/migrations/*.sql')"
list="" marked=""
while IFS= read -r f; do
  [ -n "$f" ] || continue
  list+="- \`$f\`"
  if removes "$f"; then
    list+=" **要確認: 消す・変える SQL を含む**"
    marked=1
  fi
  list+=$'\n'
done <<<"$files"
warning="承認する前に、1 つ前のリリースのコードが、消す・変える表や列をもう使っていないことを確かめてください"
{
  echo "### ${tag} で本番の DB に当たる migration"
  printf '%s\n' "${list:-なし}"
  [ -z "$marked" ] || printf '**%s**\n' "$warning"
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
[ -z "$marked" ] || echo "::warning title=Destructive migration::${warning}"
echo "commit=$commit" >>"${GITHUB_OUTPUT:-/dev/null}"
