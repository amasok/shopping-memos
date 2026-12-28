# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（断りがなければ auth）。DB を通す確かめは `*.db.test.ts`。段階ごとに別のブランチと PR にし、同じタグで出す。

## 段階 1: サーバー（入り口はまだない）

触るファイル: `schema.ts`・`migrations/`、`emailChangePolicy.ts`・`DrizzleEmailChangeRepository.ts`（新規）、`DrizzleGroupInviteRepository.ts`（`clearInvitesToUser` を足す）、`accountDeletionExecution.ts`（`detachLoginHistory`）、`authRecordPurge.ts`（`purgeAuthRecords`）、`authRecordReader.ts`（`viewAuthRecords`）、`emailChangeMail.ts`・`otpIdentifier.ts`（新規）、`userNotifier.ts`・`notifyUserById.ts`・`email/EmailSender.ts`・`email/templates/otp.ts`・`notice.ts`、`server.ts`（`session.create.after` と、コードの識別子を作る所の切り出し）、`keyedHash.ts`（用途のラベル）、`policies.ts`、`notificationKinds.ts` とお知らせの文言（`components/features/notifications/messages.ts`）、`routers/emailChange.ts`（新規）・`routers/index.ts`・`error-format.ts`、`modules/identity/domain/errors.ts`、`shared/schemas/emailChange.ts`（新規）、`api/maintenance/auth-records/route.ts`（コメント）、`privacy/page.tsx`、`scripts/auth-investigation.sh`、`docs/operations/auth-investigation.md`・`encryption-keys.md`

- [x] 1.1 `email_changes` の schema と migration（足すだけ。頭に `SET LOCAL lock_timeout = '5s'`）。当てた DB で、前の版の退会の実行が通ることを確かめる
- [x] 1.2 `emailChangePolicy.ts` と `begin`（「コードを送っただけでは何も変わらない」「使われているアドレスでも同じ応答とメールになる」「続けて送ると断る」「1 日の上限を超えると送らない」「宛先の上限は応答から分からない」「変更のコードは平文で残らない」）
- [x] 1.3 `confirm`（「コードを入れるとアドレスが変わる」「使われているとコードが合った後にだけ分かる」「同時に同じアドレスへ変えると 1 人だけが変わる」「3 回まちがえるとコードが無効になる」「同時に照合しても 3 回まで」「5 分を過ぎたコードでは変わらない」「別のアドレスや別のセッションではコードを使えない」「ログインのコードと変更のコードは互いに使えない」「途中で失敗したら何も変わらない」）
- [x] 1.4 セッションとコードの後始末（「ほかの端末はログアウトしこの端末は続く」「前のアドレスの未使用のコードではログインできない」「変更と重なった前のアドレスのログインは残らない」）と、group-e2ee の招待の 3 つの Scenario。前と新しいアドレスの両方に招待がある人でも確かめる
- [x] 1.5 router とメール（「10 分を過ぎたセッションでは始められない」「前のアドレスに知らせが届く」、notifications「アドレスの変更がお知らせとメールの両方で届く」、「知らせを送れなくてもアドレスは変わる」「グループとパスキーと復旧キーはそのまま使える」「退会の猶予中に変えても申し込みは続く」）。`guards.test.ts` の一覧にも足す。Preview の許可リストの外では届かず応答が同じことも確かめる
- [x] 1.6 調査と退会（data-protection の Scenario）。スクリプトのテストは `npm run test:scripts`。手順書に、前後のアドレスのそれぞれで見ることと、印の読み方、`passkey_notified` に変更のコードと知らせも入ること、乗っ取られた人には前のアドレスでログインしないよう頼むことを書く。`encryption-keys.md` の、暗号化した列の表と、`EMAIL_LOOKUP_KEY` を入れ替えると引けなくなる記録に、`email_changes` を足す
- [x] 1.7 プライバシーポリシー（「変えた記録がプライバシーポリシーに出る」）
- [x] 1.8 lint・build・関係するテスト。レビューに、アドレスの有無のもれ・同時実行・ロックの順・セッションの観点を入れる

## 段階 2: 画面

触るファイル: `src/app/settings/change-email/page.tsx`・`ChangeEmailForm.tsx`（新規）、`components/features/account/messages.ts`、`AccountActions.tsx`、`EncryptionGate.tsx`（`KEYLESS_PATHS`）、`e2e/auth/change-email.spec.ts`（新規）、`AGENTS.md`・`docs/design-doc.md`

- [x] 2.1 入り口（「設定画面に表示名とメールアドレスが出る」「オフラインではアドレスの変更を押せない」）
- [x] 2.2 `ChangeEmailForm`（「前のアドレスを使えなくてもパスキーで確かめて変えられる」「パスキーを使えなければログインし直すよう案内する」「応答が届かなくても変わっていれば完了になる」、使われているときと上限の文、再送の 60 秒、鍵を開けていなくても画面が開くこと）
- [x] 2.3 E2E 1 本: 2 つの端末でログイン → 一方でアドレスを変える → 新しいアドレスが出て、もう一方はログアウト → 新しいアドレスでログインすると前のデータが見える（「変えた後は新しいアドレスで同じアカウントに入る」）
- [x] 2.4 文書: `AGENTS.md`（画面・表）、`docs/design-doc.md`
- [x] 2.5 lint・build・関係するテストと、2.3 の `npm run test:e2e:local -- change-email`
- [x] 2.6 Preview で、許可リストのアドレス 2 つを使い、変更・前のアドレスへの知らせ・パスキーでの確かめ直し・元のアドレスへの変え直しを確かめる
