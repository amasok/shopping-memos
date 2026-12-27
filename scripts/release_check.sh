#!/usr/bin/env bash
# リリースのタグを確かめる (#460。.github/workflows/release.yml から呼ぶ)。
#   release_check.sh <タグの名前> <コミット>
# - タグが vX.Y.Z の形
# - コミットが origin/main に入っている
# - origin/production (いま本番に出ているコミット) から前に進む (古いタグの出し直しや、枝分かれは止める)
# 通ったら、出すコミットを GITHUB_OUTPUT に、今回当たる migration の一覧を GITHUB_STEP_SUMMARY に書く (承認する人が見るため)。
set -euo pipefail

[ $# -eq 2 ] || { echo "usage: release_check.sh <tag> <commit>" >&2; exit 2; }
tag="$1"
commit="$(git rev-parse --verify "$2^{commit}")"

die() { printf '::error title=Cannot release::%s\n' "$*"; exit 1; }

[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die "タグは vX.Y.Z の形にしてください"
git merge-base --is-ancestor "$commit" refs/remotes/origin/main || die "タグのコミットが main に入っていません"
git rev-parse -q --verify refs/remotes/origin/production >/dev/null || die "production ブランチがありません"
git merge-base --is-ancestor refs/remotes/origin/production "$commit" || die "いま本番に出ているコミットより前か、枝分かれしたコミットです。戻すときは main で revert して、新しいタグを付けてください"

files="$(git -c core.quotePath=false diff --name-only refs/remotes/origin/production "$commit" -- 'src/infrastructure/db/drizzle/migrations/*.sql')"
{
  echo "### ${tag} で本番の DB に当たる migration"
  if [ -n "$files" ]; then printf '%s\n' "$files" | sed 's/.*/- `&`/'; else echo "なし"; fi
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
echo "commit=$commit" >>"${GITHUB_OUTPUT:-/dev/null}"
