# Design: お知らせとプッシュ通知（#376）

文言・画面・プライバシーの文は `design-ui.md`。鍵を持つ人・渡し直しの言葉は #300 の設計と同じ。

## 今の作りで分かっていること

- 安全のメールは、変更をコミットした後にルーターや hooks から送っている。グループの出来事には知らせがない
- Preview の DB は本番の写しで、暗号化の鍵も同じ。写しに入った登録は、そのままだと Preview からも復号できて送れる
- ログインし直すと新しいセッションができ、前のセッションの行は期限まで残る。ログアウト・すべての端末からのログアウト・退会では、セッションの行が消える
- 招待された人には、承認されるまでグループの ID を返していない（`listReceived`）
- 新しい Service Worker（SW）は、利用者が［更新］を押すまで待つ

## D1: 置き場所と層

新しいコンテキスト `src/modules/notifications/`。identity と e2ee の infrastructure がこれを呼び、notifications はどのコンテキストも呼ばない。

| 層 | ファイル | 中身 |
|---|---|---|
| domain | `notificationKinds.ts` | 種類の一覧、対応が要る種類か、グループの ID を持つか、プッシュの区分。純粋なデータで、画面と SW も使う |
| domain | `pushEndpoint.ts` | 送り先の URL の確かめ（純粋関数） |
| infrastructure | `runWithNotices.ts` | トランザクションとお知らせの書き込み（D3） |
| infrastructure | `DrizzleNotificationRepository.ts` | 一覧・既読・掃除 |
| infrastructure | `DrizzlePushSubscriptionRepository.ts`・`webPush.ts`・`dispatchPush.ts` | 登録・暗号化・送信（段階 3） |
| API | `src/infrastructure/trpc/routers/notifications.ts` | D4・D6。「対応が済んだか」は e2ee と identity の読み取りをここで組み合わせる |

## D2: お知らせの表

`notifications`:

| 列 | 中身 |
|---|---|
| `id` | 主キー |
| `user_id` | 受け取る人。`users` へ cascade |
| `kind` | 種類。CHECK は付けない（種類を足すたびに制約の作り直し = contract になるため）。書くときは型で確かめ、読むときは知っている種類だけを引く |
| `group_id` | NOT NULL、既定は空文字。グループに関わらない種類では空文字。外部キーは付けない（消えたグループの知らせも残すため） |
| `created_at`・`read_at` | 起きた時刻と、見た時刻（まだなら NULL） |

- 索引: `(user_id, created_at)`、`(created_at)`（掃除）、**`(user_id, kind, group_id)` の一意の索引（`read_at IS NULL` の行だけ）**
- **見ていない行は、同じ種類・同じグループで 1 つだけ**。重なったら `ON CONFLICT ... DO UPDATE` で `created_at` を新しくする。申し込みと取り消しを何度くり返しても、相手に並ぶのは 1 行のまま。件数の列は持たない
- 名前・メールアドレス・申し込んだ人の ID は入れない。どれも要らない（申し込んだ人は、開いた先の画面が出す）
- 招待（`invite_received`）と断られた（`join_declined`）には、グループの ID を入れない。知らせる相手が、まだ ID を知らない人だから。知らないグループを何十個作って招待されても、1 行で済む
- 残すのは `created_at` から 90 日（見たかどうかによらない。ログイン履歴と同じ長さ）。`purgeAuthRecords` の、退会の前の段で消す

## D3: 記録

`runWithNotices(db, (tx, notices) => ...)` を作る。`db.transaction` を流し、`notices.add(userIds, kind, groupId?)` が同じ `tx` で行を入れる。招待だけは、相手を利用者 ID でなくアドレスの HMAC で引くので、別の入口 `notices.addByEmailHash` にする。段階 3 では、コミットの後にだけ `dispatchPush` を呼ぶ処理をここに足す。例外で戻ったら、行も残らず、プッシュも出ない。出来事の側のコードは、段階 3 で変わらない。

| 種類 | 入れる場所 | 受け取る人 |
|---|---|---|
| `join_requested` | `GroupInviteService.requestJoin` | 鍵を持つオーナー（`findKeyHolders` とオーナーの両方に当たる人） |
| `rekey_requested` | `requestRekey` | 鍵を持つメンバー。本人を除く |
| `invite_received` | `invite` | そのアドレスの利用者。いなければ何も入らない。有効な参加の申し込みがもうある人にも入れない |
| `join_approved` | `approve`（参加のときだけ） | 申し込んだ人 |
| `join_declined` | `reject`（参加のときだけ）、有効な申し込みのある招待の `cancel` | 申し込んだ人。期限の過ぎた申し込みは知らせない |
| `group_ownership_received` | `accountDeletionExecution` の `leaveGroup` | 引き継いだ人 |
| `group_removed` | `DrizzleGroupRepository.removeMember` | 外された人。**メンバーの行を実際に消したときだけ**。自分で抜けたときは入れない |
| `group_deleted` | `deleteInTransaction`、退会の実行で消すグループ | 消した人（退会する人）を除くメンバー |
| `group_key_loss` | 退会の `request`（作れたときだけ）と、実行の `postpone` | 鍵を持つ最後の人が抜けるグループの、残るメンバー（今のメールの `keyLossGroups` と同じ）。メールの量の上限はかけない |
| `passkey_added` | `passkeyHooks` の `after` | 本人 |
| `passkey_removed` | `server.ts` の `deleteOwnPasskey` | 本人 |
| `key_passkey_added`・`key_passkey_removed`・`recovery_replaced` | `KeySetService` の `addPasskeyWrap`・`deletePasskeyWrap`・`replaceRecovery` | 本人 |
| `reset_requested`・`reset_cancelled`・`reset_executed` | `KeyResetService` の `request`（作れたときだけ）・`cancel`・`execute` | 本人 |
| `deletion_requested`・`deletion_cancelled`・`deletion_postponed` | `DrizzleAccountDeletionRepository` の `request`（作れたときだけ）・`cancel`、実行の `postpone` | 本人 |

- `withInviteLock`・`withLock` の中の `db.transaction` を `runWithNotices` に替え、ロックした対象（`LockedInviteGroup`・`LockedKeySet`）に `addNotice` を足す。サービスは種類と相手だけを渡す
- `DrizzleAccountDeletionRepository` の `request` と `cancel` は今は 1 文なので、トランザクションにする。`request` は入れ直しの 1 回ごとに別のトランザクションにする。`cancel` は「ほかのロックを待つ文と一緒に流さない」と書いてあるが、足すのは本人の `users` の KEY SHARE だけで、実行は申し込みの行を `skipLocked` で飛ばすので、待ち合わない。コメントもそう直す
- **例外は `passkey_added` だけ**。登録の行は Better Auth のプラグインが書くので、同じトランザクションにできない。上限の数え直しで消されなかったと分かってから別に入れ、失敗はログに出すだけにする。メールのアドレスを引く前に入れ、アドレスが読めなくても残す（メールは今どおり送る）
- **招待の応答で、登録済みかを分からせない**: 下の 1 文を `email_hash` で引く形にし、登録の有無で文の数も応答も変えない。登録していない人は、後で登録したときに今の「届いた招待」で気づく
- **`removeMember` は、相手がメンバーかを確かめずに成功する**（今の作り）。消した行がないのに知らせると、オーナーが知っている ID の他人に通知を送れてしまう。平文のグループは `RETURNING`、暗号化したグループは `memberIds` で、消したことを確かめてから入れる。応答は変えない
- **ロックの順**: 入れる文は、いつも次の形にする

  ```sql
  INSERT INTO notifications (...)
  SELECT ... FROM users WHERE id = ANY(...) ORDER BY id FOR KEY SHARE
  ON CONFLICT (user_id, kind, group_id) WHERE read_at IS NULL DO UPDATE SET created_at = excluded.created_at
  ```

  - 先に `users` の行を押さえる。素の `VALUES` だと、見ていない行があるときは `users` を待たずに進み、退会の実行（本人の `users` → 招待の行 → お知らせの行）とデッドロックする。行がないときは、消えた人への外部キー違反で、招待そのものが失敗する。この形なら、消えた人は 0 行で飛ばされる
  - 入れるのは「グループのロックの後、招待・申し込みの行を書く前」。退会の実行の「鍵の組 → グループ → 本人の `users` → 招待などの行」とそろう
  - `cancel` は、申し込んだ人が `deleteInvite` の中でしか分からない。`findJoinRequesterByInvite(inviteId)` を `LockedInviteGroup` に足し、「申し込んだ人を読む → お知らせ → 消す」にする。`reject` も、お知らせを先に入れる
  - `deleteOwnPasskey` は、パスキーの行を消す前にお知らせを入れ、消せた行がなければトランザクションを戻す
- メールは今の場所のまま送る。お知らせの行からは作らない

## D4: 読み取りと既読

| 手続き | 認可 | 振る舞い |
|---|---|---|
| `notifications.list` | protected + `assertExpectedUser` | 自分の行を新しい順に 50 件、まだ見ていない件数を返す |
| `notifications.markRead` | protected + `assertExpectedUser` | 一覧で受け取った `{ id, createdAt }` を 50 件まで。自分の行で、`created_at` が同じものだけに `read_at` を入れる。見た後に新しくなった行を、見たことにしない（時刻の前後で比べると、遅れてコミットされた行を見落とす）。`created_at` はミリ秒までにして、行き来で値を変えない |

- 認可は `ctx` の利用者で行い、`expectedUserId` は食い違いを断るだけに使う（別のタブで利用者が替わったとき、今の人のお知らせを前の人の画面に出さない）。`list` は、前の版の画面のために省略できる。ほかの人の行の ID を渡しても 0 件で、有無も分からない
- **対応が済んだかは、行に書かず、読むときに調べる**。承認・断り・取り消し・期限切れ・脱退と道が多く、書き忘れが出るため。対応が要る 4 種類は、次があるときだけ「まだ」で、なければ `isDone: true` にし、件数にもホームにも入れない
  - `join_requested`・`rekey_requested`: そのグループに、自分が承認できる同じ種類の申し込みがある（`approvableRequestCondition`）
  - `invite_received`: 有効で、まだ参加を申し込んでいない招待がある（`listReceivedInvites`）
  - `group_key_loss`: 自分が今もメンバーで、ほかの人の退会で今も読めなくなりうる（`findGroupNotice` の `key-loss` の判断を使い回す。同じグループに「消える」知らせもあるときは、画面はそちらだけを出すが、ここでは「まだ」にする）。取り消し・鍵の受け取り・グループの削除で済む
- 画面では `NotificationsContext` が 1 つだけ持つ（`AccountDeletionContext` と同じ形）。取り直すのは、起動・画面に戻ったとき（前から 30 秒以上）・SW からプッシュの合図が来たときだけ。端末の DB には置かない

## D5: 送り方は Node の crypto で書く

| | `web-push` 4.0.0 | Node の `crypto` |
|---|---|---|
| 足す依存 | 間接も含めて 17 個 | 0 |
| 保守 | 4.0.0 は 2026-11-06（前の版から 2 年 10 か月ぶり。ESM への書き換え）。npm に出せる人は 1 人。型（`@types/web-push`）は 3.6.4 まで | 自分たち。約 80 行 |
| 送信 | 待ち時間の上限は無通信の時間だけ。応答の本文を上限なく読む | `fetch` で決められる |

**Node の `crypto` で書く。** 要るのは RFC 8291 の暗号化（P-256 の ECDH、HKDF、AES-128-GCM）と、RFC 8292 の JWT（ES256）だけで、どちらも標準の関数にある。試作は RFC 8291 の 5 節の例と 1 バイトも違わなかった。この例をテストに置く。本文に入れるのは区分だけなので、書き誤っても秘密は漏れず、届かないだけになる。

本文は `{"v":1,"c":"<区分>"}`。128 バイトに詰め物でそろえる（配信元に、長さで区分を見分けさせない）。区分は `join_request`・`rekey_request`・`invite`・`group`・`safety` の 5 つ。ヘッダは `TTL: 86400`、`Urgency: high`、`Content-Encoding: aes128gcm`。`Topic` は、同じ種類が続いたと配信元に分かるので付けない。

VAPID の `sub`（連絡先）は、公開リポジトリの URL を定数で持つ。RFC 8292 は `mailto:` か `https:` を認めており、個人のメールアドレスは使わない。JWT の期限は 12 時間。

## D6: プッシュの登録

`push_subscriptions`:

| 列 | 中身 |
|---|---|
| `id` | 主キー |
| `session_id` | `auth_sessions` へ cascade。**利用者はセッションから引く**（利用者の列は持たない。食い違いが起きない） |
| `endpoint`・`p256dh`・`auth` | `encryptedText`（`s1.`） |
| `endpoint_hash` | 一意。`createKeyedHasher` に用途 `pushEndpoint` を足す |
| `environment` | 登録した環境（`accountDeletionEnvironment` と同じ値） |
| `registered_at` | 最後に登録した時刻 |

| 手続き | 認可 | 振る舞い |
|---|---|---|
| `pushConfig` | protected | VAPID の公開鍵。使えなければ null |
| `registerPush` | protected + `assertExpectedUser` + 1 時間に 60 回 | 送り先を確かめて入れる。同じ `endpoint_hash` があれば、今のセッション・鍵・環境に付け替える。同じ環境の中で 1 人 10 台を超えたら `registered_at` の古いものから消す |
| `releasePush` | protected | `endpoint` の行を、だれの登録でも消す。送り先は推測できない長さの値で、知っているのはその端末だけ。前の人の登録を、今の人の端末から消せるようにするため |

tRPC の `Context` に `sessionId` を足す。登録の途中でセッションが消えたら、外部キーで失敗し `UNAUTHORIZED` にする。

### Preview から本番の端末に送らない

次の 2 つを両方置く。片方の設定を誤っても届かない。

1. **送るときに、`environment` が今の環境と同じ行だけを読む**。写しに入った本番の行は対象にならない
2. **VAPID の鍵を環境ごとに分ける**。購読は作ったときの公開鍵に結び付き、違う鍵で送ると配信元が断る（RFC 8292 の 4.2）

### 前の人のお知らせを届けない

| 場面 | 守り |
|---|---|
| ログアウト・ほかの端末からのログアウト・退会 | セッションの行と一緒に登録が消える |
| 期限切れ | 送るときに `auth_sessions.expires_at` を確かめる。掃除の前でも送らない |
| ログアウトせずに別の人がログイン・配信元に残っている分 | 端末に「だれがオンにしたか」（`pushOwner`。localStorage）を置き、下の `releaseDevicePush` を呼ぶ |

`releaseDevicePush(userId)` は 1 つだけ作り、`cleanupUserDevice`・`lockUserDevice` と、起動時に `pushOwner` が今の利用者と違うときの、どちらからも呼ぶ。

1. `pushOwner` が `userId` でなければ何もしない（新しい人の購読を消さない）
2. 購読から送り先を読み、ログイン中なら `releasePush` を呼ぶ。前の人のセッションの行が残っていても、登録が消える
3. `unsubscribe()` し、出ている通知を閉じ、最後に `pushOwner` を消す

待つのは全部で 3 秒まで。`releasePush` が失敗しても時間切れでも、`unsubscribe()` は必ず流す（`releasePush` に使うのは 2 秒まで）。`releasePush` か `unsubscribe()` に失敗したら `pushOwner` を残し、次の起動でやり直す。ログインしていないとき（`releasePush` が 401 を返したときも同じ）は、`releasePush` の結果を待たず、失敗とも数えずに `unsubscribe()` する（次に送ったとき 410 で行が消える）。同時に 2 か所から呼ばれたら、1 つ目の結果を待つ。

`pushOwner` が今の利用者なら、起動とセッションの入れ替わり（パスキーでの確かめ直し）のたびに `registerPush` を 1 回呼ぶ。これで、新しいセッションへの付け替え、作り直した DB への入れ直し、送り先の変化が、全部同じ道で直る。購読が消えていて許可が残っていれば購読し直し、できなければ設定に「止まっています」と出す。公開鍵が変わっていたときも購読し直す。

30 日アプリを開かなければセッションが切れ、プッシュも止まる。設定の文に書く。

## D7: 送信と SSRF

`dispatchPush` は、`notifyUserById` と同じく `after` で応答と切り離し、投げない。

1. 相手の登録を 10 件まで読む（環境・セッションの期限）。値は送るときに 1 件ずつ復号し、読めない行は飛ばす
2. 端末のある相手だけ、**量の上限**を確かめる（端末のない人の枠は減らさない）。超えた分はプッシュだけをやめ、お知らせの行は残る
   - グループの種類: 相手・種類・グループごとに 6 時間に 1 回、相手ごとに 24 時間に 20 回
   - 安全の種類: 相手ごとに 24 時間に 20 回。**グループの枠とは別に数える**（他人の申し込みのくり返しで、安全の知らせを止められないように）
3. 5 件ずつ並べて送る。1 件 5 秒、全体で 20 秒まで。送り直しはしない
4. 404・410 なら、その登録を消す。ほかの失敗は、ホスト名とステータスだけをログに出す。送り先の URL・鍵・利用者 ID は出さない

**送り先は信用できない入力**。登録と送信の両方で `parsePushEndpoint` を通す。

- 文字列の一致ではなく `new URL()` で解いてから見る。2048 文字まで、`https:`、ポートの指定・ユーザー名・パスワードなし
- ホストが `fcm.googleapis.com`・`updates.push.services.mozilla.com` と同じか、`.push.apple.com`・`.notify.windows.com` で終わる。ほかは断る（自前のプッシュサーバーを使うブラウザは使えない。Chrome の試験用の `jmt17.google.com` と、古い `android.googleapis.com` は入れない）
- `fetch` は `redirect: "manual"` で、3xx は失敗にする。応答の本文は読まずに捨てる
- `p256dh` は 65 バイトで先頭が `0x04`、`auth` は 16 バイト。曲線の上にない点は暗号化で例外になるので、1 件だけの失敗にする

## D8: Service Worker

- **push**: 本文の区分から、SW の中の表で文を決めて `showNotification` する。本文がない・読めない・知らない区分なら「新しいお知らせがあります」。Safari は通知を出さない SW の許可を取り消すので、**アプリを開いていても必ず出す**。`tag` は区分で、同じ区分は 1 つに置き換わる。置き換えは既定では鳴らないので、`safety` だけ `renotify: true` にする。開いている画面には合図を送り、一覧を取り直させる
- **notificationclick**: 開く先は `/notifications` だけ。本文の値を URL に使わない。開いている画面があれば先に合図を送り、アプリの中で移らせる（`WindowClient.navigate()` は、その SW が受け持っていない画面では失敗する）。1 秒以内に返事があれば `focus()`、返事か画面がなければ `openWindow()` の、どちらか 1 つだけを呼ぶ（Chrome は `focus()` の後の `openWindow()` を断る）。ログインしていなければ、その画面がログインを案内する
- **pushsubscriptionchange は使わない**。SW からは今の利用者を確かめられず、別の人に登録するおそれがある。次に開いたときに D6 の道で直る。それまでの分も、お知らせの一覧には残る
- **更新を待つ古い SW**: `push` を受けられない SW のまま購読すると、通知を出せずに許可を失う。`currentServiceWorker.ts` と同じ形で SW に尋ね、答えなければオンにさせず「アプリを更新してください」と出す。後から区分を足しても、古い SW では決まった文になる
- **`sw-kill.ts`** は変えない。SW の登録を消すと購読も無効になり（Push API の仕様）、次の送信で 410 が返って行が消える。SW が戻れば、次の起動で購読し直す。SW が登録されていない間は `serviceWorker.ready` が終わらないので、`getRegistration()` で確かめ、なければ何もしない
- 文の表と区分は `src/lib/sw/pushMessages.ts` に置き、SW に大きな依存を入れない。`/notifications` を `APP_SHELL_URLS` に足す

## D9: 環境変数・リリース・戻し方

- `VAPID_PUBLIC_KEY`（65 バイト）と `VAPID_PRIVATE_KEY`（32 バイト）の base64url。公開鍵は `pushConfig` で渡し、ビルドに埋め込まない。片方だけ・形が違う・対になっていないときは、使えない扱いにしてエラーをログに 1 回出す。**起動は止めない**
- migration は段階 1 と 3 に 1 つずつ。`CREATE TABLE` と索引だけの expand。お知らせは出来事と同じトランザクションなので、**表より先にコードが出ると、招待や退会の申し込みも失敗する**。`team-operation.md` のとおり、本番の migrate を先に流す
- 本番に出すのは、段階 1 と 2 を一緒に 1 回、段階 3 で 1 回。段階 1 だけでも壊れないが、見る画面がない
- 戻すとき（`rollback.md` に足す）: コードだけ戻せる。戻している間のお知らせは記録されない。登録は残り、もう一度出せば続きから届く。プッシュだけ止めるなら、`VAPID_PRIVATE_KEY` を消してデプロイし直す。DB を過去に戻すと登録も戻るが、端末で解除した分は 410 で消える
- VAPID の鍵を替えると、全部の端末が次の起動で購読し直すまで届かない（`rollback.md` に書く）
- `OTP_EVENT_HMAC_KEY` を替えると `endpoint_hash` が合わなくなり、同じ端末が 2 件になる。替えたら `push_subscriptions` を空にする（次の起動で入れ直される）。`encryption-keys.md` の手順に足す

## テストの方針

- 記録は `*.db.test.ts`。種類ごとに、受け取る人・例外で戻ったときに残らないこと・くり返しで 1 行のままを見る
- `account-deletion.db.test.ts` の外部キーの一覧に `notifications.user_id`（cascade）を足す。登録は `users` を直接参照しないので増えない。暗号化の列の一覧（`encryptedColumns.test.ts`）と鍵の入れ替えには、schema から自動で入る
- 送信は `fetch` を差し替える。SW の処理は純粋関数に分けて単体で見る。CI のブラウザでは本物の配信を確かめられないので、段階 3 で Preview の Android と PC の Chrome を手で確かめる

## リスク

- **セッションを奪った人は、お知らせを見たことにできる**。今のメールが残るので、本人は気づける
- **配信元に分かること**: 端末の宛先と、通知の来た時刻。文も区分も暗号化されている
- **届かないことがある**: 端末の省電力、配信元の都合、30 日開かないとき。大事なことはメールにも残る
- **通知はロック画面に出る**。ほかの人が見ても困らない文にし、退会やパスキーのことは書かない（`design-ui.md`）
- **2 つの知らせが並ぶ**: パスキーを登録して鍵にも使うと、今のメールと同じく 2 つ出る

## 確かめた資料（2026-12-24）

- RFC 8291・8292、W3C Push API
- Apple「Sending web push notifications in web apps and browsers」: iOS 16.4 以降のホーム画面のアプリだけ、許可は押したときに求める、見えない通知は許可の取り消し、本文は 4 KB まで、送り先は `*.push.apple.com`
- `web-push` の npm とソース、プッシュのホストの一覧（pushpad/known-push-services）
