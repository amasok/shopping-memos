#!/usr/bin/env bash
# openspec-guard.sh の確認。一時ディレクトリの git リポジトリで、止めるべきものを止め、
# 通すべきものを通すかを見る。
set -euo pipefail

guard="$(cd "$(dirname "$0")" && pwd)/openspec-guard.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

repo="$tmp/repo"
git init -q -b develop "$repo"
git -C "$repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
mkdir -p "$repo/openspec" "$repo/src/app" "$repo/src/components/ui" "$repo/src/modules/catalog/domain"
git -C "$repo" checkout -q -b feature/x
ln -s "$repo" "$tmp/link"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

decide() { # decide <file_path>: deny か allow
	local out
	out=$(printf '{"tool_input":{"file_path":"%s"}}' "$1" | "$guard")
	case "$out" in *'"deny"'*) echo deny ;; *) echo allow ;; esac
}

[ "$(decide "$repo/src/app/page.tsx")" = deny ] || fail "feature のブランチで src の .tsx が通った"
[ "$(decide "$repo/src/modules/catalog/domain/item.ts")" = deny ] || fail "src の .ts が通った"
[ "$(decide "$repo/src/hooks/data/new.ts")" = deny ] || fail "まだ無いディレクトリの .ts が通った"
[ "$(decide "$repo/src/test/setup.ts")" = deny ] || fail "テストの補助 (*.test.ts でない) が通った"
[ "$(decide "$tmp/link/src/app/page.tsx")" = deny ] || fail "シンボリックリンクを通したパスで通った"
[ "$(decide "$repo/docs/../src/app/page.tsx")" = deny ] || fail ".. を通したパスで通った"
[ "$(decide "$repo/src/modules/catalog/domain/__tests__/item.test.ts")" = allow ] || fail "*.test.ts が止まった"
[ "$(decide "$repo/src/components/ui/__tests__/Button.test.tsx")" = allow ] || fail "*.test.tsx が止まった"
[ "$(decide "$repo/scripts/x.ts")" = allow ] || fail "src の外が止まった"
[ "$(decide "$repo/e2e/x.spec.ts")" = allow ] || fail "e2e が止まった"
[ "$(decide "$repo/vitest.config.ts")" = allow ] || fail "設定ファイルが止まった"
[ "$(decide "$repo/src/app/globals.css")" = allow ] || fail ".css が止まった"
[ "$(decide "$repo/src/app/x.md")" = allow ] || fail ".md が止まった"

mkdir -p "$repo/openspec/changes/c"
touch "$repo/openspec/changes/c/APPROVED"
[ "$(decide "$repo/src/app/page.tsx")" = allow ] || fail "APPROVED があるのに止まった"
rm "$repo/openspec/changes/c/APPROVED"

# develop に取り込み済みの APPROVED: 変更の名前のブランチ (<種類>/ が付いてもよい) だけ通す。
git -C "$repo" checkout -q develop
mkdir -p "$repo/openspec/changes/62-o9-sync" "$repo/openspec/changes/archive"
touch "$repo/openspec/changes/62-o9-sync/APPROVED" "$repo/openspec/changes/archive/APPROVED"
git -C "$repo" add openspec
git -C "$repo" -c user.name=t -c user.email=t@example.com commit -q -m approve
git -C "$repo" checkout -q -b feature/62-o9-sync-1
[ "$(decide "$repo/src/app/page.tsx")" = allow ] || fail "承認済みの変更のブランチ (feature/<変更>-1) で止まった"
git -C "$repo" checkout -q -b 62-o9-sync develop
[ "$(decide "$repo/src/app/page.tsx")" = allow ] || fail "承認済みの変更と同じ名前のブランチで止まった"
git -C "$repo" checkout -q -b feature/other develop
[ "$(decide "$repo/src/app/page.tsx")" = deny ] || fail "承認済みの変更と関係のないブランチが通った"
git -C "$repo" checkout -q -b feature/62-o9-syncx develop
[ "$(decide "$repo/src/app/page.tsx")" = deny ] || fail "変更の名前を前に含むだけのブランチが通った"
git -C "$repo" checkout -q -b feature/archive develop
[ "$(decide "$repo/src/app/page.tsx")" = deny ] || fail "archive の名前のブランチが通った"
git -C "$repo" checkout -q feature/x

touch "$repo/.git/MERGE_HEAD"
[ "$(decide "$repo/src/app/page.tsx")" = allow ] || fail "マージの途中で止まった"
rm "$repo/.git/MERGE_HEAD"

for b in fix-12 fix/12-x refactor/x refactor-1 chore/deps chore-1 mut-feature; do
	git -C "$repo" checkout -q -b "$b" feature/x
	[ "$(decide "$repo/src/app/page.tsx")" = allow ] || fail "$b のブランチで止まった"
	git -C "$repo" checkout -q feature/x
done
git -C "$repo" checkout -q --detach feature/x
[ "$(decide "$repo/src/app/page.tsx")" = deny ] || fail "ブランチの無い (detach) worktree で通った"
git -C "$repo" checkout -q feature/x

# ---- attack: すり抜けを探すテスト。失敗は溜めて、最後にまとめて出す ----
ATK_FAILS=()
atk_fail() { ATK_FAILS+=("$1"); }
atk_json() { # atk_json <path>: path を JSON の文字列に直す (引用符・改行・空白もそのまま入る)
	python3 -c 'import json,sys; print(json.dumps({"tool_input": {"file_path": sys.argv[1]}}))' "$1"
}
atk_decide() { # atk_decide <path>
	local out
	out=$(atk_json "$1" | "$guard" 2>/dev/null)
	case "$out" in *'"deny"'*) echo deny ;; *) echo allow ;; esac
}
atk_decide_raw() { # atk_decide_raw <生の標準入力>
	local out
	out=$(printf '%s' "$1" | "$guard" 2>/dev/null)
	case "$out" in *'"deny"'*) echo deny ;; *) echo allow ;; esac
}
atk_want() { # atk_want <deny|allow> <name> <path>
	local got
	got=$(atk_decide "$3")
	[ "$got" = "$1" ] || atk_fail "$2: $1 のはずが $got ($3)"
}

arepo="$(cd "$tmp" && pwd -P)/atk"
agit() { git -C "$arepo" -c user.name=t -c user.email=t@example.com "$@"; }
git init -q -b develop "$arepo"
agit commit -q --allow-empty -m init
mkdir -p "$arepo/openspec/changes" "$arepo/src/app" "$arepo/docs" "$arepo/.worktrees"
touch "$arepo/openspec/.keep"
agit add openspec
agit commit -q -m openspec
agit checkout -q -b feature

# すり抜け: パスの形
atk_want deny "// の重なり (途中)" "$arepo//src//app/x.ts"
atk_want deny "// の重なり (先頭が //)" "/$arepo/src/app/x.ts"
atk_want deny "/./ を挟む" "$arepo/src/./app/x.ts"
atk_want deny ".. で node_modules を抜ける" "$arepo/node_modules/../src/x.ts"
atk_want deny ".. で src に入る" "$arepo/docs/../src/x.ts"
atk_want deny "まだ無い深いディレクトリ" "$arepo/src/a/b/c/d/x.ts"
atk_want deny "空白入りのファイル名" "$arepo/src/app/my file.ts"
atk_want deny "引用符入りのファイル名" "$arepo/src/app/q\"uote'x.ts"
atk_want deny "バックスラッシュ入りのファイル名" "$arepo/src/app/back\\slash.ts"
atk_want deny "ドット始まり (.ts だけ)" "$arepo/src/app/.ts"
atk_want deny ".d.ts" "$arepo/src/types/x.d.ts"
atk_want deny "日本語のファイル名" "$arepo/src/app/日本語.tsx"
atk_want deny "test を名前に含むだけ (x.testx.ts)" "$arepo/src/app/x.testx.ts"
atk_want deny "test のディレクトリでも *.test.ts でない" "$arepo/src/__tests__/helper.ts"
atk_want deny ".test.ts を途中に含むだけ (x.test.ts.ts)" "$arepo/src/app/x.test.ts.ts"
atk_want allow "src の外 (直下)" "$arepo/x.ts"
atk_want allow "src を名前に含むだけ (srcx)" "$arepo/srcx/x.ts"
atk_want allow "src が 2 段目 (e2e/src)" "$arepo/e2e/src/x.ts"
atk_want allow "node_modules の下" "$arepo/node_modules/pkg/src/x.ts"
atk_want allow ".ts.bak" "$arepo/src/app/x.ts.bak"
atk_want allow ".mjs" "$arepo/src/app/x.mjs"

# すり抜け: シンボリックリンク
ln -s "$arepo/src/app" "$arepo/docs/dirlink"
ln -s "$arepo" "$tmp/alink"
atk_want deny "ディレクトリのリンク経由 (リポジトリ内)" "$arepo/docs/dirlink/new.ts"
atk_want deny "リポジトリ全体へのリンク経由" "$tmp/alink/src/app/x.ts"
printf 'x\n' >"$arepo/src/app/real.ts"
ln -s "$arepo/src/app/real.ts" "$arepo/docs/filelink.ts"
atk_want deny "ファイルそのものがリンク (docs/filelink.ts -> src/app/real.ts)" "$arepo/docs/filelink.ts"
ln -s "$arepo/src/app/real.ts" "$arepo/docs/filelink.txt"
atk_want deny "名前が .ts でなくても、書かれる先が src の .ts なら止める" "$arepo/docs/filelink.txt"
ln -s "$arepo/src/app/real.ts" "$arepo/src/app/link.test.ts"
atk_want deny "名前が *.test.ts でも、書かれる先がテストでない .ts なら止める" "$arepo/src/app/link.test.ts"

# すり抜け: 大文字小文字 (大文字小文字を区別しないファイルシステムでは同じファイル)
if [ -d "$arepo/SRC" ]; then
	atk_want deny "大文字の SRC は同じ場所" "$arepo/SRC/app/x.ts"
fi

# 入力の形
[ "$(atk_decide_raw '{"tool_input":{"file_path":"'"$arepo"'/src/app/x.ts"}}')" = deny ] || atk_fail "素の JSON で止まらない"
[ "$(atk_decide_raw '{bad json')" = allow ] || atk_fail "壊れた JSON は通す (フックを壊さない)"
[ "$(atk_decide_raw '')" = allow ] || atk_fail "空の入力は通す"
[ "$(atk_decide_raw '{}')" = allow ] || atk_fail "tool_input なしは通す"
[ "$(atk_decide_raw '{"tool_input":{"file_path":""}}')" = allow ] || atk_fail "空の file_path は通す"
[ "$(atk_decide_raw '{"tool_input":{"file_path":null}}')" = allow ] || atk_fail "null の file_path は通す"
[ "$(atk_decide_raw '{"tool_input":{"file_path":5}}')" = allow ] || atk_fail "数の file_path は通す"
[ "$(atk_decide_raw '{"tool_input":"x"}')" = allow ] || atk_fail "文字列の tool_input は通す"
# 終了コードは常に 0 (deny は JSON で返す)。
printf '{bad' | "$guard" >/dev/null 2>&1 || atk_fail "壊れた JSON で終了コードが 0 でない"
atk_json "$arepo/src/app/x.ts" | "$guard" >/dev/null 2>&1 || atk_fail "deny のとき終了コードが 0 でない"
# deny の出力は、そのまま JSON として読める。
out=$(atk_json "$arepo/src/app/q\"x.ts" | "$guard" 2>/dev/null)
printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin)["hookSpecificOutput"]; assert d["permissionDecision"]=="deny" and d["hookEventName"]=="PreToolUse"' 2>/dev/null || atk_fail "deny の出力が JSON として読めない"

# ブランチ名
for b in fix-1 fix/a fix-x/y refactor/a refactor-1 chore/deps chore-1 mut-feature mut-a-b; do
	agit checkout -q -b "$b" feature
	atk_want allow "ブランチ $b" "$arepo/src/app/x.ts"
	agit checkout -q feature
	agit branch -q -D "$b"
done
for b in fix fixture fixx-1 Fix-1 mut mutation mut_x xfix-1 fi-x refactoring chores feat/fix-1 docs/x; do
	agit checkout -q -b "$b" feature
	atk_want deny "ブランチ $b" "$arepo/src/app/x.ts"
	agit checkout -q feature
	agit branch -q -D "$b"
done

# APPROVED の足し方と、足していないもの
ap="$arepo/openspec/changes"
mkdir -p "$ap/c1"
touch "$ap/c1/APPROVED"
atk_want allow "未追跡の APPROVED" "$arepo/src/app/x.ts"
agit add openspec
atk_want allow "ステージしただけの APPROVED" "$arepo/src/app/x.ts"
agit commit -q -m approve
atk_want allow "コミット済みの APPROVED" "$arepo/src/app/x.ts"
agit mv openspec/changes/c1 openspec/changes/archive-tmp
mkdir -p "$ap/archive"
agit mv openspec/changes/archive-tmp "openspec/changes/archive/2026-01-01-c1"
agit commit -q -m archive
atk_want allow "archive に移した APPROVED" "$arepo/src/app/x.ts"
agit rm -q -r openspec/changes/archive
agit commit -q -m "remove approve"
atk_want deny "足してから消した APPROVED" "$arepo/src/app/x.ts"
mkdir -p "$ap/c2"
printf 'x\n' >"$ap/c2/APPROVED.md"
touch "$ap/c2/NOT_APPROVED" "$ap/c2/approved"
atk_want deny "名前の似たファイル (APPROVED.md・NOT_APPROVED・approved)" "$arepo/src/app/x.ts"
rm -rf "$ap/c2"
# change のフォルダの直下でない APPROVED は数えない。
touch "$ap/APPROVED"
atk_want deny "changes の直下の APPROVED" "$arepo/src/app/x.ts"
rm "$ap/APPROVED"
mkdir -p "$ap/c3/specs"
touch "$ap/c3/specs/APPROVED"
atk_want deny "change の中の深いところの APPROVED" "$arepo/src/app/x.ts"
rm -rf "$ap/c3"
mkdir -p "$ap/archive"
touch "$ap/archive/APPROVED"
atk_want deny "archive の直下の APPROVED" "$arepo/src/app/x.ts"
rm -rf "$ap/archive"
touch "$arepo/openspec/APPROVED"
atk_want deny "openspec の直下の APPROVED" "$arepo/src/app/x.ts"
rm "$arepo/openspec/APPROVED"

# develop に APPROVED があり、ブランチが古いだけ (消したものとして出る) では通さない。
agit checkout -q develop
mkdir -p "$ap/zz"
touch "$ap/zz/APPROVED"
agit add openspec
agit commit -q -m "approve zz"
agit checkout -q feature
atk_want deny "develop だけにある APPROVED (ブランチは古い)" "$arepo/src/app/x.ts"
# develop を取り込んだあとも、ほかの変更の APPROVED を自分の承認としない。
agit merge -q --no-edit develop
atk_want deny "develop を取り込んで入った、ほかの変更の APPROVED" "$arepo/src/app/x.ts"
# 手元の develop が古くても、origin/develop があればそちらとの分かれ目で比べる。
agit checkout -q -b stale develop
agit update-ref refs/remotes/origin/develop develop
agit branch -q -f develop develop~1
atk_want deny "手元の develop が古い (origin/develop に zz の承認がある)" "$arepo/src/app/x.ts"
agit branch -q -f develop origin/develop
agit update-ref -d refs/remotes/origin/develop
agit checkout -q -b zz-1 develop
atk_want allow "取り込み済みの変更 zz のブランチ zz-1" "$arepo/src/app/x.ts"
agit checkout -q -b feat/zz-2 develop
atk_want allow "取り込み済みの変更 zz のブランチ feat/zz-2" "$arepo/src/app/x.ts"
agit checkout -q -b zz develop
atk_want allow "取り込み済みの変更 zz と同名のブランチ" "$arepo/src/app/x.ts"
agit checkout -q -b z-1 develop
atk_want deny "変更名の一部だけ (z-1)" "$arepo/src/app/x.ts"
agit checkout -q -b zzz develop
atk_want deny "変更名を前に含むだけ (zzz)" "$arepo/src/app/x.ts"
agit checkout -q -b zz_x develop
atk_want deny "区切りが - でない (zz_x)" "$arepo/src/app/x.ts"
agit checkout -q -b feat/xzz develop
atk_want deny "/ のあとが変更名で始まらない (feat/xzz)" "$arepo/src/app/x.ts"
agit checkout -q -b archive develop
atk_want deny "archive という名前のブランチ" "$arepo/src/app/x.ts"

# worktree の中のパス
agit checkout -q -b w0 develop~1 # zz を承認する前 (openspec/ はある)
agit worktree add -q "$arepo/.worktrees/w1" -b w1 w0
atk_want deny "worktree の中 (承認なしのブランチ)" "$arepo/.worktrees/w1/src/app/x.ts"
atk_want deny "worktree の中 (まだ無いディレクトリ)" "$arepo/.worktrees/w1/src/new/x.ts"
atk_want deny "本体から見て worktree 経由の .." "$arepo/src/../.worktrees/w1/src/app/x.ts"
agit worktree add -q "$arepo/.worktrees/zz-3" -b zz-3 develop
atk_want allow "worktree の名前でなくブランチ名で見る (zz-3)" "$arepo/.worktrees/zz-3/src/app/x.ts"
# worktree の MERGE_HEAD は、その worktree の git-dir にある。本体の MERGE_HEAD では通らない。
touch "$arepo/.git/MERGE_HEAD"
atk_want deny "本体だけが MERGE_HEAD (worktree w1 は通さない)" "$arepo/.worktrees/w1/src/app/x.ts"
rm "$arepo/.git/MERGE_HEAD"
touch "$(git -C "$arepo/.worktrees/w1" rev-parse --absolute-git-dir)/MERGE_HEAD"
atk_want allow "worktree の MERGE_HEAD" "$arepo/.worktrees/w1/src/app/x.ts"
atk_want deny "worktree の MERGE_HEAD は本体を通さない" "$arepo/src/app/x.ts"

# detach
agit checkout -q --detach w0
atk_want deny "detach" "$arepo/src/app/x.ts"
agit checkout -q --detach zz-1
atk_want deny "detach (承認済みの変更のブランチと同じコミットでも)" "$arepo/src/app/x.ts"

# openspec/ が無いリポジトリでは何もしない。リポジトリでない場所も通す。
nospec="$(cd "$tmp" && pwd -P)/nospec"
git init -q -b develop "$nospec"
mkdir -p "$nospec/src/app"
atk_want allow "openspec の無いリポジトリ" "$nospec/src/app/x.ts"
mkdir -p "$tmp/plain/src/app"
atk_want allow "git リポジトリでない場所" "$tmp/plain/src/app/x.ts"

# develop が無いリポジトリでも、落ちずに判断する (承認なしなら止める)。
agit checkout -q w0
agit branch -q -m develop trunk
atk_want deny "develop が無い (trunk)" "$arepo/src/app/x.ts"
agit branch -q -m trunk develop

# 大文字の拡張子も同じファイルとして止める。APPROVED は Edit / Write では置かせない (fix- のブランチでも)。
atk_want deny "大文字の拡張子 (.TS)" "$arepo/src/app/x.TS"
atk_want deny "APPROVED を置く" "$arepo/openspec/changes/c/APPROVED"
atk_want deny "changes の直下に APPROVED を置く" "$arepo/openspec/changes/APPROVED"
atk_want deny "archive の下に APPROVED を置く" "$arepo/openspec/changes/archive/2026-01-01-c/APPROVED"
atk_want deny "大文字で APPROVED を置く" "$arepo/OpenSpec/changes/c/APPROVED"
agit checkout -q -b fix-99 w0
atk_want deny "fix- のブランチで APPROVED を置く" "$arepo/openspec/changes/c/APPROVED"
atk_want allow "APPROVED 以外の仕様の文書" "$arepo/openspec/changes/c/design.md"
agit checkout -q w0

if [ "${#ATK_FAILS[@]}" -gt 0 ]; then
	printf 'ATTACK FAIL (openspec-guard): %d 件\n' "${#ATK_FAILS[@]}" >&2
	for f in "${ATK_FAILS[@]}"; do printf ' - %s\n' "$f" >&2; done
	exit 1
fi

echo "ok: openspec-guard"
