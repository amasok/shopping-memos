# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。DB を通す確かめは `*.db.test.ts`。段階ごとに `feature/360-account-deletion-<段階>` のブランチと、1 つの PR で実装する。段階 1〜4 を develop にためてから、本番に 1 回で出す。

## 段階 1: 表と、ログイン履歴の読み取り

触るファイル: `src/infrastructure/db/drizzle/schema.ts`・`migrations/`、`src/modules/identity/infrastructure/authRecordReader.ts`（`viewAuthRecords`・`readLogins`・`readViews`・`recordView`）、`src/app/api/maintenance/auth-records/route.ts`、`scripts/auth-investigation.sh`

- [ ] 1.1 `account_deletions` を足し、`login_events`・`auth_record_views` に `email_hash`・`user_id` の NULL・CHECK を足す migration を 1 つ作る。`migrate-production.yml` の `Check migrations are expand-only` と同じ確認を手元で通す。前の形の INSERT（`user_id` だけ）が migration の後も通ることを DB のテストで確かめる
- [ ] 1.2 調査の読み取りで、退会した人の履歴を HMAC で引き、印を付け、閲覧を記録する（「退会した人のログイン履歴も見られる」「登録し直した人は前の履歴と今の履歴が分かる」「いない利用者なら見つからないと返す」「見たことが記録に残る」「500 件を超える記録も最初の 1 件まで見られる」）
- [ ] 1.3 `scripts/auth-investigation.sh` と `_test.sh` で、印を「（退会した人の記録）」と出す。`docs/operations/auth-investigation.md` と、`encryption-keys.md` の `EMAIL_LOOKUP_KEY` の注意を直す

## 段階 2: 退会の規則と実行

触るファイル: 新しい `accountDeletionPolicy.ts`・`accountDeletionExecution.ts`、`DrizzleGroupRepository.ts`（`deleteInTransaction` を分ける）、`encryptedGroup.ts`（`expelMember`・`releaseGroupRows` の引数、`findKeyHolders` を外に出す）、`DrizzleKeySetRepository.ts`（`lockKeySetForWrite`）、`SyncPushService.ts`・`DataMergeService.ts`・`routers/sync.ts`（401 への変換）

- [ ] 2.1 domain の `decideGroupOutcome`・`chooseSuccessor`・`shouldPostpone` を作る（「選んだ人が抜けていたら別の人に引き継ぐ」「申し込みの後に作ったグループも引き継ぐ」「メンバーのいないグループがあっても退会は終わる」「消すグループの鍵のことでは延びない」の規則の分）
- [ ] 2.2 `deleteInTransaction` と `expelMember` を、外のトランザクションから使える形に分ける。今のテストを変えずに通す
- [ ] 2.3 行の付け替えと、消す前の最後の確かめを作る（「足した商品・タグ・リストがそのまま残る」「前に抜けたグループの行も残る」「ほかの人の個人のリストの商品も残る」「グループを消すと選んだときは、ほかの人の足したものがその人に残る」「鍵が届いていてまだ開いていない人の足したものも残る」「消すグループの、退会する人のリストは中の商品も消える」「1 人のグループは一緒に消える」「選んだ人がオーナーになる」）
- [ ] 2.4 1 人分の実行を作る。ロックの順・やり直し・延期・ログイン履歴の切り離しを含む（「期限の前には消えない」「途中で失敗したら元のまま残り次にやり直す」「2 つのプロセスが同時に掃除しても 1 回だけ」「申し込みの後に最後の人になったら、知らせてから 7 日延びる」「長く掃除が動かなくても、知らせずには実行しない」「実行と重なって作ったグループが、だれも入れないまま残らない」「猶予の間に鍵を渡せば読める」「退会するとログイン履歴は利用者から切り離されて残る」「退会した人の履歴も 90 日で消える」「別の環境の申し込みは実行しない」）。同じグループの 2 人が同時に退会する場合、実行と平文のグループへのコードでの参加が重なる場合と、`users` を参照する外部キーの一覧のテストも足す
- [ ] 2.5 `lockKeySetForWrite` の後に利用者を確かめる（「実行と重なった送信は記録も残らない」。鍵の組がある人とない人、push と merge の 4 通り）

## 段階 3: 申し込みの API・メール・掃除

触るファイル: 新しい `DrizzleAccountDeletionRepository.ts`・`routers/accountDeletion.ts`、`routers/index.ts`、`rate-limit/policies.ts`、`email/EmailSender.ts`・`email/templates/notice.ts`、`userNotifier.ts`・`notifyUserById.ts`（アドレスを直接渡す道）、`authRecordPurge.ts`（`purgeAuthRecords`）

- [ ] 3.1 `preview`・`status`・`request`・`cancel` を作る（「申し込むと 7 日後の日付が出てメールが届く」「10 分を過ぎたログインでは申し込めない」「鍵の準備をしていない人も申し込める」「二重の申し込みは期限を変えない」「1 日に 4 回目の申し込みは断られる」「オーナーでないグループは指定できない」「選んでいないグループがあると申し込めない」「メンバーでない人は引き継ぐ相手にできない」「確かめないと申し込めない」「別の端末でも取り消せる」「鍵をなくした人も取り消せる」「ログインしただけでは取り消されない」「取り消すとオーナーのまま残る」「取り消しと実行が重なってもどちらか 1 つになる」）
- [ ] 3.2 メール 5 種類と、残るメンバーへの知らせ、`groupNotice` を作る（「申し込みをくり返してもメールは増え続けない」と、「残るメンバーに知らせが届く」「消えるグループの画面に日付が出る」の API の分。メンバーでない人が取れないことを含む）
- [ ] 3.3 `purgeAuthRecords` の最後に実行を足す（「期限を過ぎると掃除で消える」「1 人の失敗でほかの人の退会は止まらない」「実行の後は空のアカウントになる」「猶予の間は同じアカウントに入る」）

## 段階 4: 画面と文書

触るファイル: `src/app/settings/page.tsx`、新しい `src/app/settings/delete-account/page.tsx`・`src/components/features/account/`・`GroupDepartureNotice.tsx`、`src/app/groups/[id]/page.tsx`、上の知らせを置くレイアウト、`src/app/privacy/page.tsx`

- [ ] 4.1 退会の画面を作る（design-ui.md。「申し込むと 7 日後の日付が出てメールが届く」「選んでいないグループがあると申し込めない」「確かめないと申し込めない」「10 分を過ぎたログインでは申し込めない」の画面の分）
- [ ] 4.2 上の知らせと取り消し、グループの画面の知らせを作る（「別の端末でも取り消せる」「消えるグループの画面に日付が出る」「残るメンバーに知らせが届く」の画面の分）
- [ ] 4.3 プライバシーポリシーの文を替える（「退会で残るものがプライバシーポリシーに出る」）
- [ ] 4.4 セッションのない端末の扱いを、退会した利用者で確かめる（「退会の後に開いた端末のデータが消える」）。E2E `e2e/auth/account-deletion.spec.ts` に、申し込み → 知らせ → 取り消しを 1 本足す
- [ ] 4.5 `docs/operations/rollback.md` に戻し方と Preview の DB の Reset を、`ARCHITECTURE.md`・`PRD.md` に退会を書く
- [ ] 4.6 `npm run lint`・`npm run test:run`・`npm run build`・`npm run spec:validate` と、`test:e2e:local` で関係する spec（settings・group-crud・login・account-deletion）を通す
- [ ] 4.7 リリース: develop へのマージを止める → ユーザーの確認 → `migrate-production.yml` → 成功を確かめる → main の PR をマージ → Preview の DB を Reset する
