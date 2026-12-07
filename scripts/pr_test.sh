#!/usr/bin/env bash
# pr.sh のテスト。一時のリポジトリ (origin は bare) と偽の gh で、
# レビューの記録が無い・古い commit を push も PR もしないこと、記録があれば PR を作ることを確かめる。
set -u
script="$(cd "$(dirname "$0")" && pwd)/pr.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
fail() { echo "FAIL: $*" >&2; fails=$((fails + 1)); }

# 偽の gh: 引数を記録する。pr list は FAKE_GH_EXISTING を返す。
mkdir -p "$tmp/bin"
cat >"$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_GH_LOG"
case "$1 $2" in
"pr list") printf '%s\n' "${FAKE_GH_EXISTING:-}" ;;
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
FAKE_GH_EXISTING="https://github.com/example/repo/pull/1" run pr "feat: x" "$tmp/body.md" || fail "pr: 既存の PR への push が失敗した: $(cat "$tmp/out")"
[ "$(git ls-remote origin refs/heads/feature/x | cut -f1)" = "$sha2" ] || fail "pr: 既存の PR に push していない"
grep -q "pr create" "$FAKE_GH_LOG" && fail "pr: 既存の PR があるのに作った"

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
report "$tmp/rel.md" "$dsha" PASS
run security-ok "$tmp/rel.md" || fail "security-ok: develop を拒んだ"
: >"$FAKE_GH_LOG"
run pr --base main "release: x" "$tmp/body.md" || fail "pr: リリースの PR が失敗した: $(cat "$tmp/out")"
grep -q -- "pr create --base main --head develop" "$FAKE_GH_LOG" || fail "pr: main 向けの gh pr create を呼んでいない"
echo d >d && git add d && git commit -qm d
report "$tmp/rel2.md" "$(git rev-parse HEAD)" PASS
run security-ok "$tmp/rel2.md" || fail "security-ok: develop の 2 回目を拒んだ"
run pr --base main "release: x" "$tmp/body.md" && fail "pr: origin/develop と違う develop でリリースの PR を通した"
[ "$(git ls-remote origin refs/heads/develop | cut -f1)" = "$dsha" ] || fail "pr: リリースで develop を push した"

[ "$fails" -eq 0 ] || { echo "pr_test: $fails failed" >&2; exit 1; }
echo "pr_test: ok"
