---
name: land
description: shopping-memos の作業ブランチ (.worktrees/<branch>) を develop に取り込む前に、npm の lint / typecheck / test:run で確かめ、セキュリティレビューを記録して scripts/pr.sh pr で develop 向けの PR を出し、CI を待つ。マージのあとに worktree とブランチを片付ける。「develop に取り込んで」「PR 作って」のとき使う。
---

# land

develop へは、必ず PR で取り込みます (ブランチ保護で develop への直の push はできません)。push と PR の作成は `scripts/pr.sh` だけで行います (`scripts/hooks/pr-guard.sh` が直の `git push`・`gh pr create` を止めます)。

前提: 取り込むブランチが、レビューで承認され、テスト担当の確認も済んでいること。change を実装したブランチなら、archive が済んでいること (`openspec/changes/archive/` に移り、`openspec/specs/` に取り込まれている)。済んでいなければ、取り込む前に実装担当に頼みます (`.claude/rules/feature-design.md` の「archive の手順」)。

## 1. 確かめる

worktree の中で、develop の最新を取り込んでから回します。

```sh
cd .worktrees/<branch> && git fetch -q origin && git merge --no-edit origin/develop
cd .worktrees/<branch> && npm ci && npm run lint && npm run typecheck && npm run test:run
```

- `scripts/`・`.claude/`・`openspec/` を変えたなら `npm run test:scripts` と `npm run spec:validate` も回します。
- `src/` を変えたなら、E2E の結果 (`npm run test:e2e:local`。テスト担当が流したもの) を PR の本文に書きます (`.claude/rules/testing.md`)。
- 失敗したら、出力の末尾だけを見て止まり、担当に直してもらいます。

## 2. セキュリティレビューを記録する

`CLAUDE.md` の「PR の前のセキュリティレビュー」のとおりです。

1. `git rev-parse HEAD` で完全な sha を取り、名前を付けないレビューのサブエージェント 1 人 (`.claude/agents/security-reviewer.md` の観点) に、`origin/develop...HEAD` をセキュリティの観点だけで見てもらいます。依頼には要件と差分の場所と sha だけを渡し、結果に `REVIEWED: <sha>` の行と、最後の行の `VERDICT: PASS` / `VERDICT: FAIL` を入れてもらいます。
2. high・medium があれば直してコミットし、直したところだけを同じ担当に確かめてもらいます。
3. 結果をスクラッチパッドに置いて `scripts/pr.sh security-ok <report-file>` を実行します。**記録のあとにコミットしたら、レビューからやり直します。**

## 3. PR を出す

1. PR の本文をスクラッチパッドに書きます。
   - Issue ごとに 1 行の `Closes #n: 何をどう直したか`。change があれば、archive のあとのパス
   - 別の Issue にしたもの
   - テストの結果 (lint・typecheck・test:run、E2E の件数)
   - 本文は日本語で書きます (タイトルは英語の Conventional Commits)。
   - 末尾に `🤖 Generated with [Claude Code](https://claude.com/claude-code)` を付けます。セッション URL・個人の名前・メールアドレス・`/Users/` で始まるパスは載せません。
2. 実行します。既に PR があれば push だけをします。
   ```sh
   cd .worktrees/<branch> && scripts/pr.sh pr "<英語のタイトル>" <本文のファイル>
   ```
3. CI を待ちます: `gh pr checks <PR の番号> --watch --fail-fast`。落ちたら `gh run view <run id> --log-failed | tail -50` で理由を見て、担当に直してもらいます (直したら 2. からやり直し)。
4. 表示された URL と CI の結果を、3 行以内で伝えます。

## 4. 片付ける (マージのあと)

PR のマージはユーザーに任せます (ユーザーが任せたときだけ、CI が通ったら `gh pr merge <番号> --squash --delete-branch`)。マージされたら片付けます。

```sh
gh pr view <番号> --json state --jq .state   # MERGED を確かめる
git worktree remove .worktrees/<branch> && git branch -D <branch> && git worktree prune
git fetch -q origin --prune
```

- worktree に未コミットの変更があると `worktree remove` は止まります。`--force` で消す前に、それがだれの変更か確かめます。
- Dependabot など pr.sh を通らない develop 向けの PR は、マージの前に CLAUDE.md の「pr.sh を通らずに develop に入る PR も、マージの前にセキュリティレビューを通す」に従う (リリースでレビューを省く前提のため)。
- develop → main のリリースは、develop にいて HEAD を origin/develop にそろえ、`scripts/pr.sh pr --base main "<タイトル>" <本文のファイル>` で作ります (push はしない。レビューの記録は要りません)。DB の変更を含むリリースは `.claude/rules/team-operation.md` の「DB の変更を含むリリース」に従います。
