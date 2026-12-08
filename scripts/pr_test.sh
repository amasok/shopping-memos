#!/usr/bin/env bash
# pr.sh のテスト。一時のリポジトリ (origin は bare) と偽の gh で、
# レビューの記録が無い・古い commit を push も PR もしないこと、記録があれば PR を作ることを確かめる。
set -u
script="$(cd "$(dirname "$0")" && pwd)/pr.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
fail() { echo "FAIL: $*" >&2; fails=$((fails + 1)); }

command -v jq >/dev/null || { echo "pr_test: jq が要ります" >&2; exit 1; }
# 偽の gh: 引数を記録する。pr list は FAKE_GH_PRS (JSON の配列) に --jq の式をかけて返す。
mkdir -p "$tmp/bin"
cat >"$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_GH_LOG"
case "$1 $2" in
"pr list")
	q=.
	while [ $# -gt 0 ]; do [ "$1" = --jq ] && q=$2; shift; done
	printf '%s' "${FAKE_GH_PRS:-[]}" | jq -r "$q"
	;;
"pr create") echo "https://github.com/example/repo/pull/1" ;;
esac
EOF
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" FAKE_GH_LOG="$tmp/gh.log"
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

git init -q --bare -b develop "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/repo" 2>/dev/null
repo="$tmp/repo"
cd "$repo" || exit 1
git checkout -q -b develop
mkdir scripts && cp "$script" scripts/pr.sh
echo a >a && git add a scripts/pr.sh && git commit -qm init && git push -q origin develop
git checkout -q -b feature/x
echo b >b && git add b && git commit -qm b
printf 'body\n' >"$tmp/body.md"

run() { bash scripts/pr.sh "$@" >"$tmp/out" 2>&1; }
report() { # report <file> <sha> <verdict>
	printf '# review\nREVIEWED: %s\n- low: none\nVERDICT: %s\n' "$2" "$3" >"$1"
}
remote_has() { git ls-remote --exit-code -q origin "refs/heads/$1" >/dev/null 2>&1; }
record_dir="$(git rev-parse --path-format=absolute --git-common-dir)/pr/security-review"
sha=$(git rev-parse HEAD)

# --- security-ok
run security-ok "$tmp/none.md" && fail "security-ok: 無いファイルを受け付けた"
report "$tmp/fail.md" "$sha" FAIL
run security-ok "$tmp/fail.md" && fail "security-ok: VERDICT: FAIL を受け付けた"
report "$tmp/old.md" "$(git rev-parse HEAD~1)" PASS
run security-ok "$tmp/old.md" && fail "security-ok: 前の commit のレビューを受け付けた"
printf 'REVIEWED: %s\nVERDICT: PASS\nあとがき\n' "$sha" >"$tmp/notlast.md"
run security-ok "$tmp/notlast.md" && fail "security-ok: 最後の行でない VERDICT を受け付けた"
printf 'REVIEWED: %s0\nVERDICT: PASS\n' "$sha" >"$tmp/prefix.md"
run security-ok "$tmp/prefix.md" && fail "security-ok: sha の行が完全一致でないのに受け付けた"
[ -e "$record_dir/$sha" ] && fail "security-ok: 失敗したのに記録が残った"

# --- pr: 記録が無ければ push も PR もしない
: >"$FAKE_GH_LOG"
run pr "feat: x" "$tmp/body.md" && fail "pr: 記録が無いのに通った"
remote_has feature/x && fail "pr: 記録が無いのに push した"
[ -s "$FAKE_GH_LOG" ] && fail "pr: 記録が無いのに gh を呼んだ"

# --- 記録して pr: push して develop 向けの PR を作る
report "$tmp/ok.md" "$sha" PASS
run security-ok "$tmp/ok.md" || fail "security-ok: 正しい結果を拒んだ: $(cat "$tmp/out")"
[ -f "$record_dir/$sha" ] || fail "security-ok: common dir の下に記録が無い"
[ -n "$(git status --porcelain)" ] && fail "security-ok: 作業ツリーにファイルを作った"
run pr "feat: x" "$tmp/body.md" || fail "pr: 記録があるのに失敗した: $(cat "$tmp/out")"
[ "$(git ls-remote origin refs/heads/feature/x | cut -f1)" = "$sha" ] || fail "pr: レビューした commit を push していない"
grep -q -- "pr create --base develop --head feature/x --title feat: x --body-file $tmp/body.md" "$FAKE_GH_LOG" || fail "pr: develop 向けの gh pr create を呼んでいない: $(cat "$FAKE_GH_LOG")"

# --- 開いている PR があれば、push だけで PR は作らない
echo c >c && git add c && git commit -qm c
sha2=$(git rev-parse HEAD)
run pr "feat: x" "$tmp/body.md" && fail "pr: 記録のあとのコミットを通した"
[ "$(git ls-remote origin refs/heads/feature/x | cut -f1)" = "$sha" ] || fail "pr: 記録のない commit を push した"
report "$tmp/ok2.md" "$sha2" PASS
run security-ok "$tmp/ok2.md" || fail "security-ok: 2 回目を拒んだ"
: >"$FAKE_GH_LOG"
FAKE_GH_PRS='[{"url":"https://github.com/example/repo/pull/1","isCrossRepository":false}]' run pr "feat: x" "$tmp/body.md" || fail "pr: 既存の PR への push が失敗した: $(cat "$tmp/out")"
[ "$(git ls-remote origin refs/heads/feature/x | cut -f1)" = "$sha2" ] || fail "pr: 既存の PR に push していない"
grep -q "pr create" "$FAKE_GH_LOG" && fail "pr: 既存の PR があるのに作った"

# --- フォークの同じ名前のブランチの PR は、自分たちの PR として扱わない
: >"$FAKE_GH_LOG"
FAKE_GH_PRS='[{"url":"https://github.com/example/repo/pull/9","isCrossRepository":true}]' run pr "feat: x" "$tmp/body.md" || fail "pr: フォークの PR があるときに失敗した: $(cat "$tmp/out")"
grep -q "pr create" "$FAKE_GH_LOG" || fail "pr: フォークの PR を自分たちの PR と取り違えた"
grep -q "pull/9" "$tmp/out" && fail "pr: フォークの PR の URL を出した"

# --- 引数のファイルは、呼び出したディレクトリからの相対で読む
mkdir -p sub && cp "$tmp/body.md" sub/rel-body.md
report sub/rel-report.md "$sha2" PASS
(cd sub && bash ../scripts/pr.sh security-ok rel-report.md >"$tmp/out" 2>&1) || fail "security-ok: サブディレクトリからの相対パスを読めない: $(cat "$tmp/out")"
: >"$FAKE_GH_LOG"
(cd sub && bash ../scripts/pr.sh pr "feat: x" rel-body.md >"$tmp/out" 2>&1) || fail "pr: サブディレクトリからの相対パスを読めない: $(cat "$tmp/out")"
grep -q -- "--body-file $repo/sub/rel-body.md" "$FAKE_GH_LOG" || fail "pr: 本文のファイルを絶対パスにしていない: $(cat "$FAKE_GH_LOG")"
rm -r sub

# --- 未コミットの変更があれば止める
echo dirty >>b
run pr "feat: x" "$tmp/body.md" && fail "pr: 未コミットの変更があるのに通った"
git checkout -q -- b

# --- base の制限
run pr --base main "release" "$tmp/body.md" && fail "pr: 作業ブランチから main への PR を通した"
run pr --base feature/y "x" "$tmp/body.md" && fail "pr: develop・main 以外の base を通した"
run pr "x" "$tmp/none.md" && fail "pr: 本文のファイルが無いのに通った"

# --- develop → main (リリース): push しない。origin/develop と同じ commit だけ
git checkout -q develop
dsha=$(git rev-parse HEAD)
run pr "x" "$tmp/body.md" && fail "pr: develop から develop への PR を通した"
# リリースは、記録が無くても PR を作る (レビューの記録が要るのは develop 向けの PR だけ)。
[ -e "$record_dir/$dsha" ] && fail "前提: develop の HEAD に記録がある"
: >"$FAKE_GH_LOG"
run pr --base main "release: x" "$tmp/body.md" || fail "pr: 記録の無いリリースの PR が失敗した: $(cat "$tmp/out")"
grep -q -- "pr create --base main --head develop" "$FAKE_GH_LOG" || fail "pr: main 向けの gh pr create を呼んでいない"
[ -e "$record_dir/$dsha" ] && fail "pr: リリースで記録を作った"
# 記録があっても、origin/develop と違う develop では止まる。
echo d >d && git add d && git commit -qm d
report "$tmp/rel2.md" "$(git rev-parse HEAD)" PASS
run security-ok "$tmp/rel2.md" || fail "security-ok: develop を拒んだ"
: >"$FAKE_GH_LOG"
run pr --base main "release: x" "$tmp/body.md" && fail "pr: origin/develop と違う develop でリリースの PR を通した"
[ -s "$FAKE_GH_LOG" ] && fail "pr: origin/develop と違う develop で gh を呼んだ"
# 記録が無く、origin/develop と違う develop でも止まる。
echo e >e && git add e && git commit -qm e
run pr --base main "release: x" "$tmp/body.md" && fail "pr: 記録が無く origin/develop と違う develop でリリースの PR を通した"
[ "$(git ls-remote origin refs/heads/develop | cut -f1)" = "$dsha" ] || fail "pr: リリースで develop を push した"

[ "$fails" -eq 0 ] || { echo "pr_test: $fails failed" >&2; exit 1; }
echo "pr_test: ok"
