#!/usr/bin/env bash
# openspec-guard: Claude Code の PreToolUse フック (Edit|Write|MultiEdit)。
#
# 振る舞いを変える作業で、仕様 (OpenSpec の change) をユーザーが承認する前にコードを
# 書き始めないようにする (.claude/rules/feature-design.md)。src/ の下の .ts・.tsx
# (テストのファイル *.test.ts・*.test.tsx は除く) を書き換えようとしたとき、そのブランチが
# develop から分かれたあとに openspec/changes の下に APPROVED を足していなければ止める。
#
# 通すもの:
#   - src/ の外のファイル、.ts・.tsx 以外のファイル、テストのファイル (*.test.ts・*.test.tsx)
#   - ブランチ名が fix- / fix/ で始まる (自明な不具合の修正。change は要らない)
#   - ブランチ名が refactor- / refactor/ ・ chore- / chore/ で始まる
#     (振る舞いを変えないリファクタ、依存の更新。change は要らない)
#   - ブランチ名が mut- で始まる (/mutation スキルの一時の worktree。わざと壊して、捨てる)
#   - マージの途中 (MERGE_HEAD がある。ぶつかったところの解決)
#   - develop (origin/develop があればそちら) との分かれ目と比べて openspec/changes/**/APPROVED が足されている
#     (コミット済み・未コミット・アーカイブ後の archive/ の下のどれでもよい)
#   - ブランチ名が <変更> か <変更>-… (前に feature/ などの <種類>/ が付いてもよい) で、
#     develop に取り込み済みの openspec/changes/<変更>/APPROVED がある
#     (仕様を先に develop に取り込み、段階ごとのブランチで実装するとき。例: feature/62-o9-sync-1)
#
# APPROVED は、ユーザーが仕様を確かめたあとにリーダーが置く。実装担当は自分で置かない。
set -u
# 編集するファイルのリポジトリが信用できないもの (展開した物など) でも、その .git/config の
# core.fsmonitor でコマンドを動かさないよう、このフックの中の git ではすべて切る。
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false

input=$(cat)
# パスを、実際に書かれる場所に直す。
#   - 先頭の // を / にし、.. を字面で畳む (まだ無いディレクトリを .. でまたいですり抜けないように)
#   - ある所までのシンボリックリンクを、ファイルそのものを含めて解決する
#   - 大文字小文字を区別しないファイルシステム (macOS) でも、実際の名前の綴りにそろえる
file=$(printf '%s' "$input" | python3 -I -c 'import json, os, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
p = (d.get("tool_input") or {}).get("file_path", "")
if not isinstance(p, str) or not p.startswith("/"):
    sys.exit(0)
p = os.path.normpath("/" + p.lstrip("/"))
head, tail = p, []
while not os.path.lexists(head) and head != "/":
    head, t = os.path.split(head)
    tail.insert(0, t)
head = os.path.realpath(head)
fixed = "/"
for part in [x for x in head.split("/") if x]:
    try:
        names = os.listdir(fixed)
    except OSError:
        names = []
    if part not in names:
        part = next((n for n in names if n.lower() == part.lower()), part)
    fixed = os.path.join(fixed, part)
print(os.path.join(fixed, *tail))')

[ -n "$file" ] || exit 0
shopt -s nocasematch

dir=$(dirname "$file")
while [ ! -d "$dir" ] && [ "$dir" != "/" ]; do dir=$(dirname "$dir"); done
top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || exit 0
top=$(cd "$top" 2>/dev/null && pwd -P) || exit 0

# このガードは openspec を使うリポジトリにだけ効かせる。
[ -d "$top/openspec" ] || exit 0

# 前を外すところも、大文字小文字を区別しない。
case "$file" in "$top"/*) rel=${file:${#top}+1} ;; *) exit 0 ;; esac

deny() {
	python3 -I -c 'import json,sys
print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": sys.argv[1]}}, ensure_ascii=False))' "$1"
	exit 0
}

# 承認の印は、ユーザーが確かめたあとにリーダーが置く。Edit / Write では置かせない (自分で承認しない)。
# changes の直下 (openspec/changes/APPROVED) も含めて、どの深さでも置かせない。
if [[ "$rel" =~ ^openspec/changes/(.*/)?APPROVED$ ]]; then
	deny "openspec-guard: openspec/changes の APPROVED は、ユーザーが仕様を確かめたあとにリーダーが置きます。実装担当は置きません。"
fi

case "$rel" in *.test.ts | *.test.tsx) exit 0 ;; *.ts | *.tsx) ;; *) exit 0 ;; esac
[[ "$rel" =~ ^src/ ]] || exit 0
shopt -u nocasematch

branch=$(git -C "$top" branch --show-current 2>/dev/null)
case "$branch" in fix-* | fix/* | refactor-* | refactor/* | chore-* | chore/* | mut-*) exit 0 ;; esac

gitdir=$(git -C "$top" rev-parse --git-dir 2>/dev/null)
case "$gitdir" in /*) ;; *) gitdir="$top/$gitdir" ;; esac
[ -f "$gitdir/MERGE_HEAD" ] && exit 0

# 比べる相手は develop との分かれ目。手元の develop が古くても、ほかの変更の APPROVED を
# このブランチで足したものと取り違えない。分かれ目が無ければ (develop が無いなど)、何も足していないとみなす。
base=""
for ref in origin/develop develop; do
	git -C "$top" rev-parse -q --verify "$ref^{commit}" >/dev/null 2>&1 || continue
	base=$(git -C "$top" merge-base HEAD "$ref" 2>/dev/null) && break
	base=""
done

# 数えるのは change のフォルダの直下 (archive の後は archive/<日付>-<change>/) の APPROVED だけ。
approved=$(
	{
		# 足したものだけを見る (develop にあってこのブランチに無い APPROVED は、消したものとして出るので除く)。
		[ -n "$base" ] && git -C "$top" diff --name-only --diff-filter=ACMR "$base" -- openspec/changes 2>/dev/null
		git -C "$top" ls-files --others --exclude-standard -- openspec/changes 2>/dev/null
	} | grep -E '^openspec/changes/(archive/)?[^/]+/APPROVED$' | grep -vx 'openspec/changes/archive/APPROVED' | head -1
)
[ -n "$approved" ] && exit 0

# 取り込み済みの承認: ブランチ名が承認済みの変更の名前で始まる (archive/ の下は除く)。
for f in "$top"/openspec/changes/*/APPROVED; do
	[ -f "$f" ] || continue
	change=$(basename "$(dirname "$f")")
	[ "$change" = archive ] && continue
	case "$branch" in "$change" | "$change"-* | */"$change" | */"$change"-*) exit 0 ;; esac
done

reason="openspec-guard: ブランチ ${branch:-(不明)} には、承認済みの仕様 (openspec/changes/<変更>/APPROVED) がありません。振る舞いを変える作業は、OpenSpec の change (proposal・specs) を書いてレビューし、ユーザーが確かめてリーダーが APPROVED を置いてから実装します (.claude/rules/feature-design.md)。develop に取り込み済みの承認済みの変更を実装するなら、ブランチ名を <種類>/<変更>-… (例: feature/62-o9-sync-1) にしてください。自明な不具合の修正なら fix/…、振る舞いを変えないリファクタなら refactor/…、依存の更新なら chore/… のブランチにしてください。/mutation の一時の worktree なら、--detach ではなく -b mut-<元のブランチ> で作ってください。止まった理由が分からなければ、リーダーに SendMessage で聞いてください。"

deny "$reason"
