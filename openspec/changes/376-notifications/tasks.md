# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。DB を通す確かめは `*.db.test.ts`。段階ごとに `feature/376-notifications-<段階>` のブランチと 1 つの PR にする。本番には、段階 1 と 2 を一緒に 1 回、段階 3 で 1 回出す。

## 段階 1: 記録と API

触るファイル: `schema.ts`・`migrations/`、新しい `src/modules/notifications/`（`notificationKinds.ts`・`runWithNotices.ts`・`DrizzleNotificationRepository.ts`）、`GroupInviteService.ts`（`invite`・`cancel`・`requestJoin`・`requestRekey`・`approve`・`reject`）、`GroupInviteRepository.ts`・`DrizzleGroupInviteRepository.ts`（`withInviteLock`・`LockedDrizzleInviteGroup`。`addNotice` と `findJoinRequesterByInvite` を足す）、`KeySetService.ts`・`KeyResetService.ts`・`KeySetRepository.ts`・`DrizzleKeySetRepository.ts`（`withLock`・`addNotice`）、`GroupRepository.ts`・`DrizzleGroupRepository.ts`（`deleteInTransaction`・`removeMember`）、`routers/identity.ts`（`removeMember` で、だれが外したかを渡す）、`accountDeletionExecution.ts`（`leaveGroup`・`postpone`・消すグループ）、`DrizzleAccountDeletionRepository.ts`（`request`・`cancel`）、`passkeyHooks.ts`（`after`）・`auth/server.ts`（`deleteOwnPasskey`）、新しい `routers/notifications.ts`、`authRecordPurge.ts`、`src/app/privacy/page.tsx`

- [x] 1.1 表 `notifications` と索引の migration を 1 つ作る。`account-deletion.db.test.ts` の外部キーの一覧に `notifications.user_id` を足す（「退会した人のお知らせが消える」）
- [x] 1.2 種類の一覧と `runWithNotices` を作る（「申し込みをくり返しても 1 件のまま」「見た後の新しい出来事は別の 1 件になる」「失敗した出来事のお知らせは残らない」）。入れる文は、先に `users` を押さえる形にする（design の D3）
- [x] 1.3 招待・申し込み・承認・断りで記録する（「参加の申し込みが鍵を持つオーナーに届く」「鍵の渡し直しの申し込みが渡せる人に届く」「招待が登録済みの宛先に届く」「登録していない人への招待でも応答は変わらない」「承認と断りが申し込んだ人に届く」「多くのグループから招待されても 1 件」「招待された人の退会と重なっても招待は失敗しない」）。もう申し込んでいる人への招待で増えないことも見る
- [x] 1.4 外す・消す・引き継ぎで記録する（「外された人にだけ届く」「メンバーでない人を外してもお知らせはできない」「消されたグループのメンバーに届く」「退会でオーナーを引き継いだ人に届く」「平文のグループでも名前が行に入らない」「鍵を持つ最後の人の退会が残る人に届く」）。断り・取り消し・パスキーの削除と、退会の実行が重なる場合も流す
- [x] 1.5 安全の種類を記録する（「パスキーの追加と削除がお知らせとメールの両方で届く」「パスキーの登録が上限で取り消されたら残らない」「鍵と復旧キーの変更が届く」「鍵の作り直しの流れが届く」「退会の流れが届く」「二重の申し込みではお知らせが増えない」）。今のメールのテストを変えずに通す
- [x] 1.6 `list`・`markRead` を作る（「ほかの人のお知らせは読めず変えられない」「一覧を見た後に来たお知らせは残る」「ログインしていなければ読めない」「知らない種類の行は飛ばす」と、「承認した申し込みは件数から消える」「取り消された招待は件数から消える」「申し込みが 1 つでも残っていれば消えない」「読めなくなるおそれがなくなると済みになる」の API の分）
- [x] 1.7 90 日の掃除と、プライバシーポリシーのお知らせの分（「90 日を過ぎたお知らせが消える」「プライバシーポリシーにお知らせの記録が出る」）
- [x] 1.8 `npm run lint`・`test:run`・`build`・`spec:validate`、関係する `test:db` と E2E（group-invite・passkey・account-deletion）を通す

## 段階 2: ホームとベル

触るファイル: 新しい `src/contexts/NotificationsContext.tsx`・`src/components/features/notifications/`（`HomeNotices.tsx`・`NoticeRow.tsx`・`NotificationBell.tsx`・`messages.ts`）・`src/app/notifications/page.tsx`、`providers.tsx`、`Header.tsx`、`src/app/page.tsx`、`src/lib/sw/config.ts`（`APP_SHELL_URLS`）

- [x] 2.1 文の表と名前の引き方を作る（「名前を引けないグループは名前のない文になる」。「種類ごとに今のメールと同じ対処を案内する」。20 種類の全部に文があることも見る）
- [x] 2.2 `NotificationsContext` を作る（「ゲストには出ない」。起動と画面に戻ったときだけ取り直すこと、利用者が替わったら前の人の分を出さないことも見る）
- [x] 2.3 ホームに出す（「ホームに出て閉じると消える」「4 件目からは一覧に回す」「退会の申し込みは上の知らせと二重に出ない」）
- [x] 2.4 ベルと一覧を作る（「一覧を開くと件数が消える」「オフラインでは読めないと出す」と、対応が済んだものの画面の分）
- [x] 2.5 E2E `e2e/group-e2ee/notifications.spec.ts` に、申し込み → オーナーのホームに出る → 一覧 → 消える、を 1 本足す（参加の申し込みは暗号化したグループにしかなく、`e2e/auth` のサーバーはその切り替えが off のため）。`docs/design-doc.md` にコンテキストを、`rollback.md` に戻し方を書く
- [x] 2.6 `npm run lint`・`test:run`・`build`・`spec:validate` と、関係する E2E（notifications・account-deletion・navigation・fab-overlap・offline）を通す

## 段階 3: プッシュ

触るファイル: `schema.ts`・`migrations/`、`src/modules/notifications/`（`pushEndpoint.ts`・`webPush.ts`・`DrizzlePushSubscriptionRepository.ts`・`dispatchPush.ts`、`runWithNotices.ts` のコミットの後）、`crypto/keyedHash.ts`、`rate-limit/policies.ts`、`trpc/server.ts`（`Context` の `sessionId`）、`routers/notifications.ts`、`src/app/sw.ts`、新しい `src/lib/sw/pushMessages.ts`・`src/lib/push/pushSubscription.ts`、`src/lib/auth/deviceCleanup.ts`（`cleanupUserDevice`・`lockUserDevice`）、`NotificationsContext.tsx`、新しい `NotificationSection.tsx`、`HomeNotices.tsx`、設定・プライバシーの画面、`.env.example`

- [x] 3.1 表 `push_subscriptions` の migration、`parsePushEndpoint`、`pushConfig`・`registerPush`・`releasePush` を作る（「知らないホストや社内のアドレスは断る」「知られた配信元は受け付ける」「送り先は暗号文で保存される」「同じ端末をくり返し登録しても 1 件」「11 台目で一番古い登録が消える」「退会した人の登録が消える」「ほかの端末からログアウトさせても届かなくなる」）
- [x] 3.2 暗号化と VAPID を作る（「暗号化が仕様の例と一致する」「対になっていない鍵では送らない」）
- [x] 3.3 `dispatchPush` を作り、`runWithNotices` につなぐ（「出来事の後に届く」「配信元が落ちていても出来事は成功する」「消えた購読の登録を消す」「取り消された出来事は送らない」「送る中身に名前が入らない」「転送を追わない」「期限の切れたセッションの端末に送らない」「写しの DB に入った本番の登録に送らない」「鍵がなければお知らせだけが動く」「申し込みをくり返しても続けて鳴らない」「他人の出来事で安全のお知らせは止まらない」）。ログに送り先が出ないことも見る
- [ ] 3.4 SW の `push`・`notificationclick` と、受けられるかの問い合わせを作る（「安全のお知らせは中身を書かない」「読めない中身でも通知を出す」「押すとお知らせの画面が開く」「開いている画面があればそこで開く」「古い Service Worker ではオンにさせない」）
- [ ] 3.5 端末の購読・付け替え・後始末を作る（「ログアウトした端末に届かない」「ログアウトせずに別の人がログインしたら前の人に届かない」「ログインし直しても届き続ける」「購読が消えていたら次の起動で直る」）。後始末と起動時の確かめのどちらが先でも、前の人の登録が消えることも見る
- [ ] 3.6 設定の「通知」とホームの案内を作る（「オンにすると登録される」「開いただけでは許可を求めない」「オフにするとその端末だけに届かなくなる」「断った端末には戻し方が出る」「iPhone のブラウザではホーム画面への追加を案内する」「登録に失敗したらオフに戻る」「案内は 1 度だけ出る」）
- [ ] 3.7 プライバシーポリシーのプッシュの分（「配信のサービスを通ることが書いてある」）。`.env.example`・`rollback.md`・`encryption-keys.md` に、鍵の作り方・止め方・替えたときのことを書く
- [ ] 3.8 Production と Preview に別々の VAPID の鍵を置き、Preview で、Android と PC の Chrome に届くこと・押して開くこと・ログアウトで止まることを手で確かめる
- [ ] 3.9 `npm run lint`・`typecheck`・`test:run`・`build`・`spec:validate` と、関係する `test:db`・E2E（settings・login・notifications）・`test:e2e:sw-lifecycle` を通す
