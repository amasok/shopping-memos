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

git init -q --bare -b main "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/repo" 2>/dev/null
repo="$tmp/repo"
cd "$repo" || exit 1
git checkout -q -b main
mkdir scripts && cp "$script" scripts/pr.sh
echo a >a && git add a scripts/pr.sh && git commit -qm init && git push -q origin main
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

# --- 記録して pr: push して main 向けの PR を作る
report "$tmp/ok.md" "$sha" PASS
run security-ok "$tmp/ok.md" || fail "security-ok: 正しい結果を拒んだ: $(cat "$tmp/out")"
[ -f "$record_dir/$sha" ] || fail "security-ok: common dir の下に記録が無い"
[ -n "$(git status --porcelain)" ] && fail "security-ok: 作業ツリーにファイルを作った"
run pr "feat: x" "$tmp/body.md" || fail "pr: 記録があるのに失敗した: $(cat "$tmp/out")"
[ "$(git ls-remote origin refs/heads/feature/x | cut -f1)" = "$sha" ] || fail "pr: レビューした commit を push していない"
grep -q -- "pr create --base main --head feature/x --title feat: x --body-file $tmp/body.md" "$FAKE_GH_LOG" || fail "pr: main 向けの gh pr create を呼んでいない: $(cat "$FAKE_GH_LOG")"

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

# --- 引数: base は main だけなので選べない
: >"$FAKE_GH_LOG"
run pr --base develop "x" "$tmp/body.md" && fail "pr: --base を受け付けた"
run pr "x" "$tmp/none.md" && fail "pr: 本文のファイルが無いのに通った"
[ -s "$FAKE_GH_LOG" ] && fail "pr: 引数が違うのに gh を呼んだ"

# --- main と、Actions が進める印のブランチからは、記録があっても push も PR もしない
main_sha=$(git ls-remote origin refs/heads/main | cut -f1)
for b in main master develop production; do
	git checkout -q -B "$b" feature/x
	run pr "x" "$tmp/body.md" && fail "pr: $b からの PR を通した"
	grep -q "ブランチ $b からは PR を作れません" "$tmp/out" || fail "pr: $b を断る理由が違う: $(cat "$tmp/out")"
done
[ -s "$FAKE_GH_LOG" ] && fail "pr: 断ったのに gh を呼んだ"
[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$main_sha" ] || fail "pr: main を push した"
for b in master develop production; do remote_has "$b" && fail "pr: $b を push した"; done

[ "$fails" -eq 0 ] || { echo "pr_test: $fails failed" >&2; exit 1; }
echo "pr_test: ok"
