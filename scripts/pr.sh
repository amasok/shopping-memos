#!/usr/bin/env bash
# pr.sh: セキュリティレビューを通した commit だけを push して、PR にする。
#
# shopping-memos は公開リポジトリで、infra/・CI・DB のマイグレーションも入っている。
# PR を作る前に、必ずセキュリティレビューを通す (CLAUDE.md の「PR の前のセキュリティレビュー」)。
#
#   scripts/pr.sh security-ok <report-file>
#       今の HEAD に、セキュリティレビューの結果を記録する。結果のファイルには
#       `REVIEWED: <HEAD の完全な sha>` の行があり、最後の行が `VERDICT: PASS` でなければならない。
#       記録は git の common dir の下 (pr/security-review/<sha>) に置き、コミットしない。
#   scripts/pr.sh pr [--base develop|main] <title> <body-file>
#       PR を作る。レビューの記録が要るのは develop 向けの PR だけ。
#       - base が develop (既定): 今の HEAD にレビューの記録があるときだけ、作業ブランチを origin に push し、
#         develop 向けの PR を作る。そのブランチの PR が既に開いていれば、push だけをして、
#         その PR の URL を出す (レビュー後の修正を載せるとき)。
#       - base が main (リリース): develop にいて、HEAD が origin/develop と同じときだけ、develop → main の PR を作る。
#         記録は確かめない (develop に入る PR ごとにレビューを通しているため)。
#         push はしない (develop に入った commit が、そのまま PR の中身になるようにする)。
#
# このスクリプトの中の push と gh pr create は、scripts/hooks/pr-guard.sh には見えない。
set -euo pipefail

die() { echo "pr: $*" >&2; exit 1; }

# 引数のファイルは、呼び出したディレクトリからの相対で読む (cd の前に絶対パスにする)。
abspath() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$PWD" "$1" ;; esac; }
case "${1:-}" in
security-ok) [ $# -lt 2 ] || set -- "$1" "$(abspath "$2")" "${@:3}" ;;
pr) [ $# -lt 2 ] || set -- "${@:1:$#-1}" "$(abspath "${!#}")" ;;
esac

root=$(git rev-parse --show-toplevel)
cd "$root"

# security_record <sha>: その commit のセキュリティレビューの記録のパス。
security_record() {
	printf '%s/pr/security-review/%s' "$(git rev-parse --path-format=absolute --git-common-dir)" "$1"
}

# report_ok <file> <sha>: 最後の行が VERDICT: PASS で、REVIEWED: <sha> の行があるか。
report_ok() {
	[ -f "$1" ] && [ "$(tail -n 1 "$1" | tr -d '\r')" = 'VERDICT: PASS' ] && grep -qx "REVIEWED: $2" "$1"
}

cmd=${1:-}; shift || true
case "$cmd" in
security-ok)
	[ $# -eq 1 ] || die "usage: pr.sh security-ok <report-file>"
	[ -f "$1" ] || die "レビューの結果のファイルがありません: $1"
	[ "$(tail -n 1 "$1" | tr -d '\r')" = 'VERDICT: PASS' ] || die "レビューの結果の最後の行が 'VERDICT: PASS' ではありません。high・medium を直して、レビューを通してから記録してください"
	sha=$(git rev-parse HEAD)
	grep -qx "REVIEWED: $sha" "$1" || die "レビューの結果に 'REVIEWED: $sha' (今の HEAD) の行がありません。今の HEAD をレビューしてもらってください (前のレビューの使い回しはしない)"
	record=$(security_record "$sha")
	mkdir -p "$(dirname "$record")"
	cp "$1" "$record"
	echo "security review: ${sha:0:12} に記録しました"
	;;
pr)
	base=develop
	if [ "${1:-}" = --base ]; then
		[ $# -ge 2 ] || die "usage: pr.sh pr [--base develop|main] <title> <body-file>"
		base=$2
		shift 2
	fi
	[ $# -eq 2 ] || die "usage: pr.sh pr [--base develop|main] <title> <body-file>"
	title=$1 body=$2
	[ -f "$body" ] || die "PR の本文のファイルがありません: $body"
	branch=$(git branch --show-current)
	[ -n "$branch" ] || die "ブランチにいません (detached HEAD)"
	case "$base" in
	develop)
		case "$branch" in
		main | master | develop | -*) die "ブランチ $branch から develop への PR は作れません。develop から作業ブランチを切ってください" ;;
		esac
		;;
	main)
		[ "$branch" = develop ] || die "main への PR は develop からのリリースだけです (今のブランチ: $branch)"
		;;
	*) die "base は develop か main だけです: $base" ;;
	esac
	[ -z "$(git status --porcelain --untracked-files=no)" ] || die "未コミットの変更があります。コミットしてからレビューを受けてください"

	sha=$(git rev-parse HEAD)
	# レビューの記録が要るのは develop 向けの PR だけ。develop → main のリリースは、
	# develop に入る PR ごとにレビューを通しているので、記録を確かめない。
	if [ "$base" = develop ] && ! report_ok "$(security_record "$sha")" "$sha"; then
		die "HEAD ${sha:0:12} のセキュリティレビューが済んでいません。origin/$base...HEAD を、名前を付けないレビューのサブエージェントにセキュリティの観点で見てもらい、結果を scripts/pr.sh security-ok <report-file> で記録してから、もう一度 pr を実行してください (記録のあとにコミットしたら、レビューからやり直し)"
	fi

	if [ "$base" = main ]; then
		git fetch -q origin develop
		[ "$sha" = "$(git rev-parse origin/develop)" ] || die "develop の HEAD (${sha:0:12}) が origin/develop と違います。origin/develop に揃えてから、もう一度実行してください"
	else
		# 確かめた commit そのものを push する。force はしない (ほかの人の push を消さない)。
		git push -q origin "$sha:refs/heads/$branch"
	fi

	# --head はブランチ名だけで絞るので、フォークの同じ名前のブランチの PR を除く。
	existing=$(gh pr list --head "$branch" --base "$base" --state open --json url,isCrossRepository \
		--jq 'map(select(.isCrossRepository | not))[0].url // ""')
	if [ -n "$existing" ]; then
		echo "$existing"
		echo "pr: 開いている PR があるので、push だけをしました"
	else
		gh pr create --base "$base" --head "$branch" --title "$title" --body-file "$body"
	fi
	;;
*)
	die "usage: pr.sh security-ok <report-file> | pr [--base develop|main] <title> <body-file>"
	;;
esac
