# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。DB を通す確かめは `*.db.test.ts`（`npm run test:db`）。

段階ごとに `feature/306-auth-pii-encryption-<段階>` のブランチと PR で実装する。段階 1〜3 をリリース A、段階 4 をリリース B で出す。archive は段階 4 の PR で行う。specs は段階 4 の後の振る舞いで書いてある。移行の間だけの振る舞い（平文も読む・`ip_hash` のない行も数える）は design の D2・D4 を正とし、段階 1 でテストを書いて、段階 4 で消す。

## 1. 暗号化と HMAC（リリース A。expand）

- [x] 1.1 `src/infrastructure/auth/__tests__/adapter-calls.db.test.ts` に、セッション・検証・`rateLimit` の呼び出しの確かめを足す（design のリスク）。design の D1 と違えば、止めてリーダーに相談する
- [x] 1.2 `keyedHash.ts` をテストを先に書いて作る（「用途が違えば HMAC の値も違う」）
- [x] 1.3 `encryptedText` に `acceptPlaintext` を足す。平文をそのまま返すこと、暗号文の形で復号できない値は例外にすること、書き込みはいつも暗号化することをテストする
- [x] 1.4 `schema.ts`: `auth_sessions` の 2 列・`auth_verifications.value`・`otp_events.ip` を `encryptedText`（`acceptPlaintext`）にし、`otp_events.ip_hash`（NULL 可）と新しいインデックスを足して migration を作る。足すだけなことを確かめる
- [x] 1.5 セッションの確かめ（「ログインしたセッションの IP と User-Agent は暗号文で保存される」「IP と User-Agent が取れないログインもできる」、移行の間: 平文の IP のセッションでもログインが続く）。Better Auth の `getIP` は `NODE_ENV` が test・development だと `127.0.0.1` を返すので、IP が取れない場合は `getIP` を差し替えるか、`NODE_ENV` を変えて流す
- [x] 1.6 `OtpEventRepository` を `ip_hash` で数える形にし、`sentFromIpToday` を移す。`ip` は `ip_hash` が NULL の行だけで読む（「コードの送信と照合の記録の IP は暗号文で保存される」「同じ IP の記録は同じ ip_hash になり、24 時間の上限が効く」「ロックは IP を変えると別に数える」、移行の間: `ip_hash` のない平文の `locked` だけがあるときもロックされる・平文の `attempted` が 9 件あるときに次の照合でロックされる・平文の行が最新の `sent` でもあるときも上限に数える・`ip` を復号できない行があってもコードの送信と照合が動く）。`encryptedColumns.test.ts` の除外を足す。`adapter-calls`・`passkey`・`passkey.attack`・`passkey.limit.attack` の `*.db.test.ts` の後始末は `inArray(otpEvents.ip, …)` で消していて、暗号化すると 0 件になるので、`ip_hash` で消す形に直す
- [x] 1.7 `verification.storeIdentifier` と `hasLiveOtp`（「コードを送っても検証の表にメールアドレスは残らない」「まちがったコードの後の書き直しでもメールアドレスは残らない」「パスキーの登録を始めても検証の表にメールアドレスは残らない」、移行の間: 切り替えの前に送ったコードでログインできる）
- [x] 1.8 `encryptingAdapter` の `rateLimit`（「1 分の回数制限の表に IP は残らない」、`key` を等号以外で使うと例外になる）
- [x] 1.9 書き戻しの確かめ（「鍵の入れ替えは認証の記録の列にも効く」、`encrypt` で平文のセッションと `otp_events` が暗号文になる）
- [x] 1.10 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`（`test:run` の全体は PR の CI で流す。手元では関係するテストだけ）

## 2. ログイン履歴・掃除・プライバシーポリシー・プロフィール画像（リリース A）

- [x] 2.1 `schema.ts` に `login_events` と `auth_record_views` を足し、migration を作る
- [x] 2.2 `loginHistoryPolicy.ts` をテストを先に書いて作る（方法の判定・User-Agent の整形・IP が空のとき・上限・期間）
- [x] 2.3 `LoginEventRepository.ts` を作り、`session.create.after` から呼ぶ（「メールのコードでログインすると履歴が 1 件残る」「パスキーでログインすると履歴が 1 件残る」「ログアウトしても履歴は残る」「まちがったコードでは履歴は増えない」「長い User-Agent と制御文字は整えて残す」「1 日に 50 件を超えるログインは履歴に残さない」「履歴の記録に失敗してもログインできる」「利用者を消すとログイン履歴も消える」）
- [x] 2.4 `authRecordPurge.ts` を作り、`session.create.after` と `sync.pull` から呼ぶ（「期限を過ぎた記録だけが消える」「期限の切れたセッションは消え、有効なセッションは残る」「途中でやめたパスキーの登録の行は消える」「ログインがなくても同期で掃除が動く」「掃除に失敗しても同期は続く」）
- [x] 2.5 プライバシーポリシーに design の D8 の文を足す（「プライバシーポリシーに記録する情報と期間が出る」）
- [x] 2.6 `users.image` を使うのをやめる（「以前の画像がある利用者にも共通のアイコンが出る」「セッションの応答に画像の URL は入らない」「グループのメンバーの一覧に画像の URL は入らない」）
- [x] 2.7 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`（`test:run` と `test:e2e:local` の全体は PR の CI で流す。手元では関係するテストだけ）

## 3. 調査用の API（リリース A）

- [x] 3.1 今の保守用の API のトークンの確かめを共通の関数に出す（今のテストがそのまま通ること）
- [x] 3.2 `authRecordReader.ts` と route をテストを先に書いて作る（「利用者の認証の記録を復号して返す」「見たことが記録に残る」「500 件を超える記録も最初の 1 件まで見られる」「期限を過ぎた記録は返さない」「閲覧を記録できなければ何も返さない」「いない利用者なら見つからないと返す」「復号できない値があってもほかの記録は返る」「調査用のトークンがないか違えば 404 を返す」「理由のない要求は断る」）
- [x] 3.3 `scripts/auth-investigation.sh` とテストを作り、`npm run test:scripts` に足す（https だけ・トークンも本文も curl の引数に出さない・応答をファイルに書かない・続きを取る・制御文字のエスケープ）
- [x] 3.4 文書: `docs/operations/auth-investigation.md`（新規。トークンは Production だけ・Sensitive、使った後の古いデプロイの片付け、履歴が 1 日 50 件に達した日の見方を含む）、`docs/operations/encryption-keys.md`（対象の列・`OTP_EVENT_HMAC_KEY` を入れ替えたときの影響・24 時間待ってからの書き戻し・A の直前に暗号文の形の行を探して消す SQL・`VACUUM FULL` の表）、`docs/INFRASTRUCTURE.md`、`.env.example`、`docs/design-doc.md` の「6. データモデル」
- [x] 3.5 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:scripts`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`（`test:run` と `test:e2e:local` の全体は PR の CI で流す。手元では関係するテストだけ）

## 4. 平文を受け付けない（リリース B。contract）

始める条件: リリース A の後 24 時間以上たち、本番で `encrypt` が済み、`status` でこの change の列の `plaintext` と `undecryptable` が 0（24 時間以内の `ip_hash` のない行に `locked` がなく数件だけなら、待たずに `encrypt` を流してよい）。Preview の `encrypt` は省いてよい（テスト用のデータだけで、残った平文は 4.2 の migration が片付けるか、30 日で消えるため）。

- [x] 4.1 `acceptPlaintext`・`ip_hash` のない行の条件・`hasLiveOtp` の元の文字列（平文の `identifier`）での検索と照合・`server.ts` の平文の `identifier` のコードの行を消す処理・`encryptedColumns.test.ts` の除外を消し、移行の間のテストを、平文を断るテストに替える
- [x] 4.2 migration（design の「B の migration」の 1〜4）を作り、`*.db.test.ts` で、平文のセッションの値が NULL になってログインが続くこと、`ip_hash` のない行が `legacy` になること、平文の検証の行が引かれなくなること、`users.image` が NULL になることを確かめる。リリース A のコードのまま当てても、ログインとコードの送信が動くことと、`migrate-production.yml` の expand の確かめに当たる文がないことも確かめる
- [x] 4.3 プライバシーポリシーから「プロフィール画像」を外し、最終更新日を直す
- [x] 4.4 `docs/operations/rollback.md` に、リリース B の migration を当てた時点から、A より前に戻せないことを書く
- [x] 4.5 `otp_events` の古いインデックスを消す Issue の本文の案を作る（Issue はリーダーが PR と一緒に作る）
- [x] 4.6 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`（`test:run` と `test:e2e:local` の全体は PR の CI で流す。手元では関係するテストだけ）
