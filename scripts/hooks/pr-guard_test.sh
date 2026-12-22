#!/usr/bin/env bash
# pr-guard.sh のテスト。止めるべきコマンドを止め、ふつうのコマンドを通すことを確かめる。
set -u
hook="$(cd "$(dirname "$0")" && pwd)/pr-guard.sh"
fails=0
check() { # check <want: deny|allow> <command> [<cwd>]
	local out json
	json=$(python3 -c 'import json,sys
d = {"tool_name": "Bash", "tool_input": {"command": sys.argv[1]}}
if sys.argv[2]:
    d["cwd"] = sys.argv[2]
print(json.dumps(d))' "$2" "${3:-}")
	out=$(printf '%s' "$json" | bash "$hook")
	if [ "$1" = deny ] && [[ "$out" != *'"deny"'* ]]; then
		echo "FAIL: should deny: $2 (${3:-})" >&2; fails=$((fails + 1))
	elif [ "$1" = allow ] && [ -n "$out" ]; then
		echo "FAIL: should allow: $2 (${3:-})" >&2; fails=$((fails + 1))
	fi
}
check deny 'git push origin main'
check deny 'git push'
check deny 'git -C /tmp/x push -u origin feature'
check deny 'git -c http.postBuffer=1 push origin main:refs/heads/x'
check deny 'cd repo && git push origin x'
check deny 'echo ok; git push --force origin x'
check deny 'gh pr create --title t --body b'
check deny 'gh pr new --fill'
check deny 'gh pr new -B develop -t x -b y'
check deny 'gh api --method post repos/owner/repo/pulls --input b.json'
check deny 'gh -R owner/repo pr create --fill'
check deny 'true && gh pr create --fill'
check deny 'gh api repos/owner/repo/pulls -f title=t -f head=x -f base=main'
check deny 'gh api -X POST /repos/owner/repo/pulls --input body.json'
check deny '/usr/bin/git push origin x'
check deny '"git" push origin x'
check deny 'bash -c "git push origin x"'
check deny 'git -c alias.p=push p origin x'
check deny 'env GIT_DIR=.git git push'
check deny "gh api graphql -f query='mutation{createPullRequest(input:{}){clientMutationId}}'"
check deny '/opt/homebrew/bin/gh pr create --fill'
check allow 'scripts/pr.sh pr "feat: add x" body.md'
check allow 'scripts/pr.sh pr --base main "release: x" body.md'
check allow 'scripts/pr.sh security-ok report.md'
check deny 'git push origin feature/x'
check deny 'gh pr create --base develop --fill'
check allow 'git log --format=%s | grep pushed'
check allow 'gh pr view 3 --json body'
check allow 'git status -sb'
check allow 'git log --oneline origin/develop..HEAD'
check allow 'gh pr view 3'
check allow 'gh pr list'
check allow 'gh pr checks 3'
check allow 'gh api repos/owner/repo/pulls/3'
check allow 'npm run test:run'
check allow ''

# ほかのリポジトリのフォルダでは通す。shopping-memos に届くか、判断がつかないときは止める
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
repo() { # repo <name> [<url>]
	git init -q "$tmp/$1"
	if [ -n "${2:-}" ]; then git -C "$tmp/$1" remote add origin "$2"; fi
}
repo infra https://github.com/amasok/infra.git
repo memos git@github.com:amasok/Shopping-Memos.git
repo none
repo mixed https://github.com/amasok/infra.git
git -C "$tmp/mixed" remote add other https://github.com/amasok/shopping-memos.git
repo pushurl https://github.com/amasok/infra.git
git -C "$tmp/pushurl" config remote.origin.pushurl https://github.com/amasok/shopping-memos.git
mkdir "$tmp/plain" "$tmp/infra/sub"
check allow 'git push -u origin x' "$tmp/infra"
check allow 'git push -u origin x' "$tmp/infra/sub"
check allow 'gh pr create --title "feat: add a record for the shopping-memos preview" --body-file b.md' "$tmp/infra"
check allow 'git push -u origin x && gh pr create --fill' "$tmp/infra"
for d in memos none mixed pushurl plain missing; do
	check deny 'git push origin x' "$tmp/$d"
	check deny 'gh pr create --fill' "$tmp/$d"
done
check deny 'cd ../memos && git push' "$tmp/infra"
check deny '(cd ../memos; git push)' "$tmp/infra"
check deny 'bash -c "cd ../memos && git push"' "$tmp/infra"
check deny 'pushd ../memos; git push' "$tmp/infra"
check deny 'git -C ../memos push' "$tmp/infra"
check deny 'git -C../memos push' "$tmp/infra"
check deny 'git --git-dir=../memos/.git push' "$tmp/infra"
check deny 'GIT_DIR=../memos/.git git push' "$tmp/infra"
check deny 'export GIT_DIR=../memos/.git; git push' "$tmp/infra"
check deny 'git push https://github.com/amasok/shopping-memos.git x' "$tmp/infra"
check deny 'git push git@github.com:amasok/Shopping-Memos.git x' "$tmp/infra"
check deny 'gh pr create -R amasok/shopping-memos --fill' "$tmp/infra"
check deny 'gh -Ramasok/x pr create --fill' "$tmp/infra"
check deny 'gh pr create --repo amasok/x --fill' "$tmp/infra"
check deny 'gh pr create --repo=amasok/x --fill' "$tmp/infra"
check deny 'GH_REPO=amasok/x gh pr create --fill' "$tmp/infra"
check deny 'gh api -X POST repos/amasok/shopping-memos/pulls --input b.json' "$tmp/infra"
check deny "gh api graphql -f query='mutation{createPullRequest(input:{}){clientMutationId}}'" "$tmp/infra"

[ "$fails" -eq 0 ] || { echo "pr-guard_test: $fails failed" >&2; exit 1; }
echo "pr-guard_test: ok"
