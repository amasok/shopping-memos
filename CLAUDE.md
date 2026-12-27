@AGENTS.md

## PR の前のセキュリティレビュー

**PR を作る前に、必ずセキュリティレビューを通す。** このリポジトリは公開されていて、infra/・CI (`.github/workflows/`)・DB のマイグレーションも入っているため。文書だけの PR も同じ。PR の向き先は main だけ。本番には `v*` のタグで出し、そのときに別のレビューは求めない (main に入るものがすべてレビューを通っている前提。`docs/operations/release.md`)。

**pr.sh を通らずに main に入る PR も、マージの前にセキュリティレビューを通す。** Dependabot の PR (npm・github-actions) や GitHub の画面から作った PR がそれに当たる。名前を付けないレビューのサブエージェント 1 人に、PR の差分 (`gh pr diff <番号>`) を下の観点 (特に足した依存・Action の固定・CI の権限) で見てもらい、high・medium が無いことを確かめてからマージする。結果は PR のコメントに 1〜3 行で残す。

1. コミットを済ませ、`git rev-parse HEAD` で今の HEAD の完全な sha を取る。名前を付けないレビューのサブエージェント 1 人 (`.claude/agents/security-reviewer.md` の観点) に、`origin/main...HEAD` をセキュリティの観点だけで見てもらう。依頼には要件と差分の場所と sha だけを渡す。結果は high/medium/low に分け、`REVIEWED: <sha>` の行を入れ、最後の行を `VERDICT: PASS` か `VERDICT: FAIL` にしてもらう。
2. high・medium があれば直してコミットし、直したところだけを同じレビュー担当に確かめてもらう (新しい HEAD の sha を渡す)。
3. 結果をファイルにして `scripts/pr.sh security-ok <report-file>` で記録する。記録は git の common dir の下に置かれ、コミットしない。記録は今の HEAD の commit に結び付くので、**記録のあとにコミットしたら、レビューからやり直す**。
4. `scripts/pr.sh pr <title> <body-file>` で、作業ブランチを push して main 向けの PR を作る (既に PR があれば push だけ)。記録の無い HEAD では止まる。

特に見る観点:

- `infra/` と `.github/workflows/`: Secrets の扱い (ログへの出力、fork の PR から読めないか)、`permissions` を絞っているか、`pull_request_target` と信用できない ref の checkout、外の Action を commit の SHA で固定しているか、本番の DB に触る job の条件
- DB のマイグレーション: 足すだけか (expand)、データを消さないか、取り込み済みの SQL を書き換えていないか
- 認証・認可: `protectedProcedure`、グループのメンバーシップ・所有者の確かめ、ほかの人のデータが読めたり書けたりしないか
- 信用できない入力 (ユーザーの入力・外の URL・外のサービスの文字列): XSS、SSRF、大きさの上限、インジェクション
- 秘密の値 (`.env` の中身・トークン・DB の URL) や個人の情報 (人の名前・メールアドレス・`/Users/` のようなローカルのパス・セッション URL) がコミットに入っていないか
- 足した依存

`scripts/hooks/pr-guard.sh` (`.claude/settings.json` の Bash の PreToolUse フック) が、`scripts/pr.sh` を通らない `git push`・`gh pr create`・PR を作る API を止める。ガードはうっかりを防ぐもので、すり抜けは止めきれない (変数で組み立てたコマンド、Bash の外の GitHub の MCP ツールなど)。止めきれないからといって、わざとすり抜けない。
