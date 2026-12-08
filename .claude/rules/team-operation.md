# チーム運用

## 体制
- 1 つの作業 (1 Issue) につき、名前付きのチームメイトは実装担当の 1 人だけにする。チームメイト名は `<リポジトリのフォルダ名>-<役割>`（例: `shopping-memos-coder`）
- 実装担当は `.claude/agents/shopping-memos-coder.md`。テストとレビューは、実装担当が名前を付けないサブエージェントとして自分で呼ぶ（`subagent_type: shopping-memos-tester` と `shopping-memos-reviewer`）。name を付けるとチームメイトになり、待つたびにリーダーへ待機の知らせが届くので付けない
- 自分の変更を自分でレビューして完了にしない。レビュー担当には、要件と差分の場所（`origin/develop...<branch>`）だけを渡し、実装の経緯は渡さない
- レビューは 1 回。直したあとの確認は、直した high・medium の箇所だけを同じレビュー担当に見てもらう
- 小さな作業（1〜2 ファイルの修正や文言の追加）は、テストかレビューのどちらか一方だけ、または呼ばずに済ませる。両方を呼ぶのは、データの保存・同期・マイグレーション・認証・セキュリティ・複数の層にまたがる変更
- 人手が欲しいときはリーダーに SendMessage で作成を依頼する（自分ではチームメイトを作れない）

## 作業
- 並行して書き換えるときは必ず git worktree を使う。メインの作業フォルダは書き換えない。置き場所は `.worktrees/<branch>`（`.gitignore` 済み）
  `git worktree add .worktrees/<branch> -b <branch> origin/develop`
- ちょっとした調査（場所探し・仕様の確認）は名前なしのサブエージェントに任せる（`subagent_type: quick-lookup`。haiku で動く）。返してほしい結論の形（「ファイル:行 — 一言」など）を指定する
- tester は実装担当の worktree で、テストのファイルだけを書いてコミットする。その間、実装担当はファイルを書き換えない。コードをわざと壊す確認（`/mutation` スキル）は、`mut-<branch>` のブランチの一時 worktree だけで行う
- 依頼に書く HEAD は、コミットの後に `git log` で確かめた値にする
- 指摘・修正・再確認の往復は、実装担当とサブエージェントの間（返ってきた agentId 宛ての SendMessage）で済ませ、リーダーを経由しない

## 仕様から実装までの流れ（OpenSpec）
- 振る舞いが変わる Issue は、仕様（OpenSpec の change の proposal・specs）→ ユーザーの承認 → 実装 → tester → reviewer の順に進める（`feature-design.md`）
- change は設計・実装の担当が作り、リーダーがユーザーに承認を取る。承認の前にコードを書かない
- tester は、specs の Scenario ごとに対応するテストがあり、通っていることを確かめ、テストのない Scenario を報告に書く
- reviewer は、実装が specs と合っているか、tasks.md のチェックがそろっているかを確かめる
- archive は、tester の結果と reviewer の LGTM がそろった後、実装の担当が同じブランチで流してコミットする（未完了のタスクがあれば止める。手順は `feature-design.md` の「archive の手順」）。reviewer がその archive のコミット（specs/ への取り込み）を確かめてから、実装の担当がリーダーに報告する

## push・PR・マージ
- 実装担当は、リーダーに頼まれないかぎり push や PR 作成をしない。ローカルブランチにコミットしたら、tester・reviewer を呼ぶ
- LGTM の後、push・PR 作成は `/land` スキルの手順で行う。develop 向けの PR は、セキュリティレビューを記録してから `scripts/pr.sh pr` で作る（CLAUDE.md の「PR の前のセキュリティレビュー」）。develop へのマージはユーザー（任されたときはリーダー）が行う
- main（本番）へのリリースはユーザーの確認が必要

## E2E はローカルで全部流す（#142）
- tester は、push の前に実装担当の worktree で `npm run test:e2e:local` を全部流し、報告に結果（プロジェクトごとの件数、失敗・スキップ）を書く。CI と同じ chromium・chromium-auth・Mobile Chrome・offline が、Docker の postgres の実行ごとの DB と、空いているポートで動く。ほかの人が使っている worktree では流さない（同じ worktree での同時実行はロックで止まる）
- リーダーは、PR の本文にその結果を書く。develop への PR では CI の E2E は動かない
- CI の E2E は、main へのリリース（main への PR と main への push）のときの最後の確認
- `npx playwright test` を直接流すときは、`E2E_PORT` を指定する。既定の 3000 で別の worktree の dev サーバーが動いていると、そのサーバーのコードに当たる

## DB の変更を含むリリース（#164）
- Vercel の本番デプロイと CI の本番 migrate（main への push）は互いを待たない。新しい列を参照するコードが先に出ると、migrate が終わるまで「column does not exist」で失敗する
- そのため、DB の変更を含む develop → main のリリースでは、**Vercel の本番デプロイより前（= main への PR をマージする前）に、本番 migrate を手動で流す**。develop への新しいマージを止めてから（migrate の後に develop に入った migration は main への push の migrate で当たり、Vercel とまた競合するため）、ユーザーの確認を取って `gh workflow run migrate-production.yml --ref develop -f confirm="migrate production"` を実行し、`Migrate Production DB` の成功を確かめてからマージする。失敗したらマージしない
- 先に当てられるのは expand（足すだけ。古いコードがそのまま動く）だけ。`Check request` は main にない migration に典型的な contract（テーブル・列・型・制約・インデックスの削除、名前の変更、型の変更、データの削除（DELETE・TRUNCATE））があると止まるが、既存の列の DROP DEFAULT や SET NOT NULL、制約の追加（UNIQUE・CHECK・FK）などは見分けられないので、expand かどうかはレビューで確かめる。contract は別のリリースに分け、main への push の migrate で流す
- main への push の migrate は残っている（マイグレーションの変更があるときだけ動く）。適用済みの分は飛ばされるので二重に流れても問題ない。手動で先に当てたリリースでも、main への push の migrate はもう一度承認を待つ（何も当たらない）。develop → main は merge commit でマージする（squash だと次の `Check request` が誤検出する）。手順は docs/features/offline-support.md の「各リリースの共通手順」
- ref・入力のチェックは誤操作の防止で、守りの境界ではない。守りは、リポジトリの書き込み権限（amasok だけ）と、Production 環境の Deployment branches と Required reviewers
- 必要なリポジトリの設定: Production 環境の Deployment branches を `main` と `develop` に絞る（ほかのブランチの job は step の前に止まる。`main` だけにすると develop からの手動の migrate が動かない）。Required reviewers に amasok を付け、管理者の迂回は切る（本番の DB に触る job は、main への push の migrate も手動の migrate も、承認してから動く。2026-12-08）。main への push の migrate は、前に CI が成功した main の commit からマイグレーション（`src/infrastructure/db/drizzle/migrations/` と `drizzle.config.ts`）の変更があるリリースだけ承認を待つ。変更がないときは `migrate-check` が判定して `migrate` job が skipped になり、承認は要らない（判断がつかないときは動かす側に倒す。`scripts/migrate_check.sh`）。手動の migrate は毎回承認する
- `NEON_DATABASE_URL` は production 環境の secret にだけ置き、リポジトリの secret の `NEON_DATABASE_URL` は消す（environment を使わない job からどのブランチでも読めてしまうため）。ci.yml の #139 のガードは、本番の URL の代わりに、リポジトリの変数 `PRODUCTION_DB_FINGERPRINT`（本番の「host/DB 名」の SHA-256。`pbpaste | bash scripts/db_fingerprint.sh` で求める。秘密ではない）と比べる（2026-12-08）

## 報告
- リーダーに報告するのは、(1) 作業が終わったとき（テストが全部通り、レビューが LGTM で、push・マージできる状態）と、(2) リーダーかユーザーの判断が必要なときだけ。途中経過や「待機します」の連絡はしない（トークン節約。2026-11-17 ユーザーの指示）
- 実装担当は、tester の結果と reviewer の LGTM がそろってから、まとめてリーダーに報告する
- リーダーも、判断が要らない途中の連絡には応答しない
- 話がループするとき（同じ指摘の往復、やる・やらないで揉める、直しても同じ失敗が続くなど）は、続けずにすぐリーダーを呼ぶ。リーダーで決められなければユーザーに聞く

リーダーへの報告は次の3点を短く。
1. 結論（PR URL など）
2. 変更したファイル
3. 残った課題

## トークン節約
- 大きいファイルは必要な範囲だけ読む（offset/limit、grep）
- コード全文を貼らない。パスと行番号で示す
- 報告は数行にする
- 同じ調査を繰り返さない。結果は相手に渡して共有する

## Vercel のデプロイ上限対策

- Vercel は main と develop だけデプロイする（`vercel.json` の `git.deploymentEnabled`）。PR ブランチのプレビューは作らない。ビルドを省略してもデプロイ数には数えられるため、デプロイ数を減らすにはマージ回数を減らす
- develop へのマージは関連 PR をまとめて行う。空コミットでの再デプロイはしない

## GitHub Actions の使用量

- 月の上限を超えないよう、CI は PR で確認し、develop への push では migrate-develop だけを動かす（Test・Build・E2E は動かさない）。E2E は main への PR と main への push だけ（#142）
- develop へのマージは関連 PR をまとめる（Vercel と同じ）。PR への push は最小限にする（push のたびに Test・Build・E2E が走る）。直しはまとめてから push する
- リポジトリは public（2026-11-17）。標準のランナーは無料だが、無駄に回さない方針は続ける（E2E はローカルが基本）
- ブランチ保護: develop は Test・Build・Scripts and Specs、main は Test・Build・E2E Tests・Scripts and Specs が通らないとマージできない（PR 必須、force push・削除は禁止）。必須チェックが必ず付くよう、CI は docs だけの変更でも動く。保護を迂回する `--admin` でのマージはしない
- fork からの PR のワークフローは、外部の人の分はすべて承認制
- Actions の設定で、外の Action をコミットの SHA 全桁で固定することを必須にしている（2026-12-08）。`uses:` には `@<sha> # vX.Y.Z` の形で書く。タグや枝の名前で書くと、そのワークフローは動かない
- 本番の migrate が失敗したら、Actions の画面か `gh run rerun <run id> --failed` で再実行する。やり直しを次の push に任せない
- SW のライフサイクル E2E（sw-e2e.yml）は SW 関連のファイルの変更と手動実行だけ（package.json は devDependencies を足しただけでも動いてしまうため対象にしない。#143）
- main へのリリースの PR では、`gh workflow run sw-e2e.yml --ref <branch>` で SW の E2E を手動で 1 回動かす（Dependabot で Next や Serwist を上げたものが含まれるとき）
