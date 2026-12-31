# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（断りがなければ group-e2ee）。DB を通す確かめは `*.db.test.ts`。段階ごとに別のブランチと PR にする。始めるのは、#428 が本番に出て archive された後。この change で本文だけが変わる Scenario は、今あるテストの名前をそろえる。

## 段階 1: E2E と specs の土台（振る舞いは変えない）

触るファイル: `e2e/auth/`（`account-deletion`・`group-crud`・`group-data-isolation`・`group-invite`・`group-members`・`group-multi-user`・`multi-select-move`・`preview-checklist`・`fixtures/db-helpers.ts`）、`e2e/group-e2ee/`、`.github/workflows/ci.yml`・`src/__tests__/ci-workflow.test.ts`（分けて流すとき）

- [x] 1.1 最新の main の `openspec/specs/` と、この change の MODIFIED の本文を全部突き合わせ、#428 などで変わった所を差分に取り込む。`npm run spec:validate`。振る舞いが変わるなら、承認を取り直す
- [x] 1.2 グループを使う spec を、スイッチが on のサーバーの `e2e/group-e2ee/` に移し、画面からの作成とメールの招待・承認に替える（design.md の D9）。ふだんのサーバーは off のまま。確かめる中身（ほかの人・ほかのグループのデータが見えないこと、外す・抜ける・消すの後の見え方）は減らさない。コードそのものと、平文からの切り替えの spec は残す
- [x] 1.3 lint と、移した spec の `E2E_GROUP_E2EE=true npm run test:e2e:local -- --project=group-e2ee <spec>`。残りは PR の CI。CI の `group-e2ee` は 1 つの job で分けずに流しているので、かかった時間を見て、上限（30 分）に近ければ分けて流す

## 段階 2: リリース A（作れなくする）

触るファイル: `src/shared/schemas/group.ts`、`routers/identity.ts`・`groupKeys.ts`、`EncryptedGroupService.ts`・`GroupKeyService.ts`・`DrizzleGroupRepository.ts`・`GroupRepository.ts`・`Group.ts`・`InviteCode.ts`・`accountDeletionExecution.ts`、`schema.ts`・`migrations/`、`switches.ts`・`policies.ts`・`error-format.ts`、`useCreateGroup.ts`・`useGroups.ts`、`src/app/groups/`、`PlainInviteSection.tsx`、`SyncEngine.ts`・`src/lib/db/index.ts`（招待の項目）、`route.e2e.ts`、`.env.example`・`playwright.config.ts`・`scripts/e2e-local.sh`・`ci.yml`（スイッチ）、`src/test/e2eeDb.ts`・`playwright-config.test.ts` と、`git grep -lE "inviteCode|invite_code"` で出るテスト

- [x] 2.1 `schema.ts` から招待の列 3 つと表 2 つを外し、migration は `invite_code` の `DROP NOT NULL` だけにする（design.md の D3）。当てた DB で、前の版の insert と A の insert がどちらも通ることを確かめる
- [x] 2.2 サーバー: 作成に鍵を必須にし、スイッチを読まない（「作ったグループは最初から暗号化されている」「鍵の付いていない作成は断られる」、account-deletion「実行と重なって作ったグループが、だれも入れないまま残らない」）。`joinByInviteCode` は DB を見ずに今の文で断り、ほかのコードの処理と回数の制限を消す（「古いアプリからコードを送っても参加できない」、rate-limit「同じ /64 の IPv6 アドレスは同じ回数として数える」）。退会から `invite_links` を外す
- [x] 2.3 `useCreateGroup` と作成のシート（「準備がまだの人は作成のシートで準備してから作れる」「個人のデータの移行がまだなら待ってもらう」「準備がまだの人は参加の前に準備を求められる」、ui-feedback「グループの作成に失敗するとシートは開いたまま」）。応答が届かなかったときに、同じグループを 2 つ作らないことも確かめる
- [x] 2.4 コードの画面を消す（「8 文字のコードの入り口はない」、sync「オフラインではグループの詳細のメンバーと招待の操作が押せない」、ui-feedback「グループへの参加の失敗はシートの中に出す」）。app-shell の「招待コードは選べる」のテストを消す
- [x] 2.5 E2E: コードの spec を消し、準備がまだの人がシートで準備して作る spec を 1 本足す。E2E 用の入り口から、招待の項目を外す
- [x] 2.6 文書: `rollback.md` の先頭の表のグループの行（切れないスイッチを案内しない）と 1.7（A の行・スイッチがなくなること・A は revert しないこと）、`encryption-keys.md` の状態の表と 9（スイッチの節を、変数を B の後まで残すことだけにする）、`docs/PRD.md`・`docs/LEARNING_GUIDE.md`・`docs/sync-implementation-status.md`・`docs/features/offline-support.md`・`.claude/agents/database-reviewer.md` と、`docs/ARCHITECTURE.md`・`docs/design-doc.md`・`AGENTS.md` のコードの説明
- [x] 2.7 lint・build・関係するテスト。レビューに、段階の順・消しすぎ・セキュリティの観点を入れる
- [x] 2.8 出す前に、本番と develop の DB で `invite_links.used_by` の行が 0 なのを確かめる → Preview で、作成・メールと QR の招待・参加・退会を確かめる → リリース（ユーザーの確認の後にタグ。`docs/operations/release.md`）→ 本番の `/api/version` の `buildTime` を Issue に控える

## 段階 3: リリース B（消す）

始める条件は design.md の D5。触るファイル: `GroupMigrationService.ts`・`GroupKeyService.ts`・`DrizzleGroupKeyRepository.ts`・`groupRows.ts`・`encryptedGroup.ts`、`groupMigration.ts`・`SyncEngine.ts`・`SyncContext.tsx`・`useE2eeApi.ts`、`DrizzleGroupRepository.ts`・`accountDeletionExecution.ts`・`DrizzleAccountDeletionRepository.ts`、`e2eeRules.ts`・`SyncPushService.ts`・`DataMergeService.ts`、`routers/groupKeys.ts`・`identity.ts`、`src/shared/schemas/groupKeys.ts`、`GroupReadiness.tsx`・`GroupEncryptionSetup.tsx`、`accountDeletionPolicy.ts`（説明）、`privacy/page.tsx`、`route.e2e.ts`・`db-helpers.ts`、`src/test/`、`migrations/`

- [x] 3.1 本番のリリース A で、グループの作成と削除ができることを確かめ、Issue に控える（招待と参加は、同じコミットの Preview で確かめた分で足りるとした。2026-12-31 に作者が了承）。そのうえで、本番と develop の `status` で、`plain` と `switching` がどちらも 0 なのを確かめる。0 でなければ始めない
- [x] 3.2 先に、消さないものを守るテストがあるのを確かめ、なければ足す（「切り替えの前に積んだ平文の変更は失われない」、平文として同期した記録のある端末が、版 1 の鍵を受け取れること）。`src/test/encryptedGroupDb.ts` を `createEncrypted` で組み立てる形に替える
- [x] 3.3 受け付けの規則を、いつも断る側にする（「グループに平文は書けない」「古いアプリは更新に進む」、e2ee「グループの行に個人の鍵の値は書けない」）。DB に直接入れた平文のグループにも、平文を書けず、移行がまだの人が送っても `sync_operations` に中身が残らないことを確かめる
- [x] 3.4 切り替えの処理と、平文・切り替え中の分岐を消す（「グループを消しても作った人は読める」「鍵が届いてから一度も開いていない人の行はオーナーに移る」、account-deletion「選んだ人が抜けていたら別の人に引き継ぐ」、notifications「グループの名前とメンバーの名前が行に入らない」）。`joinByInviteCode` を消す。切り替えの E2E と、使わなくなった E2E 用の入り口（`seed-group`・`add-group-member`）を消す
- [x] 3.5 `drizzle-kit generate --custom` で、表 2 つと列 3 つを消す migration を書く（design.md の D3）。当てた DB で、作成・名前の変更・退会・同期が通ることを確かめる。当てた DB で A のコードが動くことも、A のコードにこの migration だけを足した確認用のブランチを CI で流して確かめ、PR に書く（手元の Docker は使わない）
- [x] 3.6 プライバシーポリシーの「8. データの暗号化」から、順に切り替えることと、暗号化されるまでの説明を消す。`rollback.md` の 1.7（B の行）、`encryption-keys.md` の平文のグループの説明（11 と 12）、`docs/ARCHITECTURE.md`・`docs/design-doc.md`・`AGENTS.md` の表の説明。archive のときに、`group-e2ee` の Purpose の「今あるグループの切り替え」も直す
- [x] 3.7 lint・build・関係するテストと、E2E（PR の CI）。レビューは 2.7 と同じ観点
- [x] 3.8 出す直前に main に入れる → Preview で確かめる → 本番の `status` をもう一度見る（0 と 0）→ `MIN_CLIENT_RELEASE` を A の `buildTime` にする（ユーザーの確認）→ リリース（ユーザーの確認の後にタグ。承認の前に、本番で動いているのが A 以降なのを確かめる）→ 版・主なページ・サーバーのエラーを確かめる（作成・招待・参加は、同じコミットの Preview で確かめた）。Vercel の `E2EE_GROUP_ENCRYPTION` は、落ち着いてから #482 で消す
