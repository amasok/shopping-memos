#!/usr/bin/env bash
# pr-guard: Claude Code の PreToolUse フック (Bash)。
#
# shopping-memos は公開リポジトリで、infra/・CI・DB のマイグレーションも入っているので、
# PR の前に必ずセキュリティレビューを通す (CLAUDE.md の「PR の前のセキュリティレビュー」)。
# その確かめは scripts/pr.sh pr がする (develop 向けの PR で、HEAD の commit にレビューの記録が無ければ止まる。
# レビューの記録が要るのは develop 向けの PR だけで、develop → main のリリースには要らない)。
# pr.sh を通らずに push や PR を作ると確かめを飛ばせるので、Bash からの直の push と PR の作成を止め、
# scripts/pr.sh を使うよう知らせる。pr.sh の中で動く push と gh pr create は、このフックには見えない。
#
# これはうっかりを防ぐもので、すり抜けは止めきれない。変数で組み立てたコマンドや、
# Bash の外 (GitHub の MCP ツールなど) で PR を作るのは見えない。python3 が無いときも止めずに通す (fail-open)。
# 止めきれないからといって、わざとすり抜けない。
#
# 見分け方はわざと広くしている: 引用符を外し、パス付きの git・gh も同じに扱ったうえで、
#   - 「git」と「push」の両方の語がある (bash -c "git push"、git -c alias.p=push p、/usr/bin/git push なども)
#   - 「gh」と「pr create」(別名の「pr new」も)、または GitHub の PR を作る API (pulls への POST・createPullRequest) がある
# なら止める。そのため `grep "git push" file` のような読むだけのコマンドも止まる (その時は言い方を変える)。
set -u

input=$(cat)
reason=$(printf '%s' "$input" | python3 -c '
import json, re, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
c = (d.get("tool_input") or {}).get("command", "")
if not isinstance(c, str) or not c:
    sys.exit(0)
n = re.sub(r"[\"'"'"'`\\]", " ", c)
n = re.sub(r"\S*/(git|gh)\b", r" \1", n)
word = lambda w: re.search(r"(?<![\w.-])" + w + r"(?![\w-])", n)
hit = False
if word("git") and word("push"):
    hit = True
if word("gh") and (re.search(r"(?<![\w-])pr\s+(create|new)(?![\w-])", n) or "createPullRequest" in n
        or (re.search(r"repos/\S+/pulls/?(\s|\?|$)", n)
            and re.search(r"(?i:(-X|--method)[\s=]*POST)|(^|\s)(-f|-F|--field|--raw-field|--input)([\s=]|$)", n))):
    hit = True
if hit:
    print("deny")
')

[ "$reason" = deny ] || exit 0
python3 -c 'import json,sys
print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": sys.argv[1]}}, ensure_ascii=False))' "pr-guard: shopping-memos では push と PR の作成は scripts/pr.sh pr だけで行います。develop 向けの PR の前に、origin/develop...HEAD をセキュリティの観点でレビューしてもらい、scripts/pr.sh security-ok <report-file> で記録してください (CLAUDE.md の「PR の前のセキュリティレビュー」)。レビューの記録が要るのは develop 向けの PR だけで、develop → main のリリースは scripts/pr.sh pr --base main で記録なしに作れます。読むだけのコマンドで止まったときは、git と push を同じコマンドに並べない形に変えてください。"
exit 0
