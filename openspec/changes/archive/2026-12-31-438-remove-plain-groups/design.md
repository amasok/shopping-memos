# Design: 平文のグループの仕組みと 8 文字の招待コードを消す（#438）

土台は #300（`openspec/changes/archive/2026-12-26-300-group-e2ee/`）。コンテキストと層、依存の向き（`identity`・`sync` → `e2ee`）は変えない。

## D1: リリースを 2 つに分ける

| | リリース A: 作れなくする | リリース B: 消す |
|---|---|---|
| 平文のグループ | 新しく作れない。残っていれば、今までどおり読み書きでき、全員の準備がそろえば切り替わる | 扱う処理がない |
| 8 文字のコード | 画面・発行・照合・回数の制限を消す | 古いアプリ向けの断りも消す |
| スイッチ | コードが読まない（いつも on と同じ） | Vercel から変数を消す |
| DB | `invite_code` の NOT NULL を外す（expand）。コードは列・表を使わない | 列・表を消す（contract） |
| 戻せる先 | 直前のデプロイ | A だけ |

- **A と B を 1 回にしない。** 平文のグループが 0 なのを確かめてから出すまでの間に、準備がまだの人が平文のグループを作ると、読み書きする処理のないグループが残るため。A の後は増えないので、0 を確かめれば 0 のまま
- **列を消すのを 3 回目のリリースに分けない。** A のコードはもう列・表に触らないので、B の migration は、A のコードが動いたままでも、B のコードが先に出ても当てられる

## D2: 作成と参加（リリース A）

サーバーの `createGroupSchema` は `encryption` を必須にする。`createWithOwner` は消す（`createEncrypted` が使う `insertWithOwner` は残す）。端末の判断に頼らず、サーバーで断る。

ログインした人は、個人の鍵の準備を終えるまで `EncryptionGate` がほかの画面を使わせない。それでも、作成のときに次の 3 つが残りうる。`useCreateGroup` は平文に切り替えず（`PLAIN_ONLY` を消す）、理由ごとの例外を投げる。

| 状態 | 作成のシートに出すもの |
|---|---|
| 公開鍵の登録がまだ（パスキーで開いたまま使い続けている端末など）。サーバーの `E2EE_IDENTITY_*` の断りも同じ | 今ある `GroupEncryptionSetup`（`groupId` なし）をシートの中に出す。済んだら消え、名前の残った入力に戻る。自動では作らず、もう一度「作成」を押してもらう |
| 個人のデータの移行がまだ（`E2EE_GROUP_NOT_READY`） | 1 回だけ同期（移行もここで進む）してからやり直す。まだなら「個人のデータの暗号化が終わると作れます。少し待ってから、もう一度お試しください」 |
| 端末の鍵束の用意がまだ・鍵が閉じている | 「鍵を確かめています。少し待ってから、もう一度お試しください」。鍵が閉じていれば `EncryptionGate` が解除を求める |

- 公開鍵の登録がまだのときは、部品とは別に「先に、グループの暗号化の準備をしてください」をいつも出す。`GroupEncryptionSetup` は、端末で鍵を開けるときと、調べる通信に失敗したときに何も出さず、押しても反応がないように見えるため。部品は作成の `<form>` の外に置く（中のボタンと form で、作成が送られるため）
- 通信の失敗は、今と同じトースト（ui-feedback）。送れたか分からない入力を取っておき、同じグループを 2 つ作らない仕組み（`uncertain`）は残す
- 参加は変えない。`GroupQrScanner` と `ReceivedInvites` は、公開鍵の登録がまだなら `GroupEncryptionSetup` を出し、サーバーも `requestJoin`・`joinByQr` で本人の値を確かめている
- 残った平文のグループ（ふつうは 0）には、招待を出さない。`GroupReadiness` は残し、準備がまだの人の名前を出す

## D3: DB

**リリース A（expand）**: `ALTER TABLE groups ALTER COLUMN invite_code DROP NOT NULL` だけを、`SET LOCAL lock_timeout = '5s'` を頭に置いて当てる。A は `invite_code` を書かないので、外さないと作成が全部失敗する。ほかの 2 列には既定値がある。

- Drizzle の insert は、値を渡さない列も `default` として SQL に並べる。**A の `schema.ts` から列 3 つと表 2 つを外さないと、列を消したとたんに A の作成が失敗する**
- `schema.ts` から外して `npm run db:generate` を流すと、DROP の migration ができる。A の SQL は手で `DROP NOT NULL` だけに直し、snapshot は生成したまま（列・表のない形）にする。SQL の頭に、DB にはまだ残っていて B で消すことを書く
- B の DROP は、snapshot に差がないので `npx drizzle-kit generate --custom` で空の migration を作って書く
- A の migration は、`release.yml` がデプロイより先に当てる（`docs/operations/release.md`）。当たってから A が出るまでの間も、前の版のコードは `invite_code` を書き続けるだけ

**リリース B（contract）**: 表 `invite_links`・`invite_code_attempts` と、列 `groups.invite_code`・`invite_enabled`・`invite_code_expires_at` を消す（列の UNIQUE とインデックスは一緒に消える）。

- 0014 と同じく `SET LOCAL lock_timeout = '5s'` を頭に置き、`CASCADE` は付けない。`IF EXISTS` も付けない（想定と違えば失敗させる）
- `v*` のタグの `release.yml` で流す。承認の前に、migration の一覧に「要確認」の印が付くので、本番で動いているのが A 以降なのを確かめる
- **B は、出す直前まで main に入れない。** main に DROP があると、急ぎの直しなど、ほかのリリースのタグでも一緒に当たるため
- 消したデータは戻さない。コードは 7 日で切れるもので、`invite_links` に書くコードは前からない

**A を出す前の確かめ**: `invite_links.used_by` は `users` を参照し、cascade がない。退会の実行（`accountDeletionExecution.ts`）が今はこれを NULL にしているが、A では消す。行が残っていると、A と B の間の退会が失敗するので、本番と develop の DB で `SELECT count(*) FROM invite_links WHERE used_by IS NOT NULL` が 0 なのを見る。0 でなければ止めて相談する。人が見落とさないよう、A の migration がこの件数を確かめ、0 でなければ失敗して、デプロイの前で止まる。

端末の DB（Dexie）の `groups` の古い `inviteCode` のインデックスは、過去の版の定義なので書き換えない。版も上げない。値は `SyncEngine` が書かなくなり、所属グループの写しは同期のたびに入れ替わるので消える。

## D4: 消すものと、消さないもの

| リリース | 消すもの |
|---|---|
| A | `PlainInviteSection.tsx`、`groups/page.tsx` のコードの欄、`InviteCode.ts`、`identity` の `regenerateInviteCode`・`setInviteEnabled`、`GroupRepository` のコードと `addMemberToPlainGroup`・`createWithOwner`、`withInviteCodeRetry`、`policies.joinByInviteCode`、応答と `Group` の招待の 3 項目、`canStartGroupEncryption` と `E2EE_GROUP_ENCRYPTION_OFF`、`accountDeletionExecution.ts` の `inviteLinks` |
| B | `joinByInviteCode` の断り、`groupKeys.start`・`pendingRows`・`reencrypt`・`complete` と `GroupMigrationService`・`groupMigration.ts` の `startGroups`・`finishGroups`、`startAllowed`、`GroupReadiness.tsx`、`releasePlainRows` と、`releaseGroupRows`・`accountDeletionExecution.ts`・`removeMember` の平文と切り替え中の分岐、`e2eeRules.ts` で平文を通す分岐、`SyncPushService.ts`・`DataMergeService.ts` でグループの状態を見て記録を隠すかを決める分岐 |

**消さないもの**（名前や場所が近く、一緒に消しやすい）:

- **端末の `sealGroupRows`・`sealGroupQueue` と、`plainSynced`**。切り替えの前から開いていない端末には、平文の行と未送信の変更が残りうる。`plainSynced` を消すと、その端末は届いている版 1 の鍵を受け取れず、鍵待ちになる。`SyncEngine` の `switchGroups` から、始める・終える処理だけを抜く
- **端末の写しの `plain` と `isPlain`**。まだ同期していない古い写しを読むため
- **個人のデータの移行**（`e2ee.pendingRows`・`reencrypt`・`completeMigration`、`encryptedRows.ts`、回数の制限 `e2eeMigration`）。`groupKeys` と名前が同じだが別のもの
- **`createEncrypted` が使う `startEncryption`・`completeMigration`** と、グループの状態の列
- **`E2EE_NOT_ALLOWED_IN_GROUP`**。グループの行に `e1.p` を書く要求を断るのに使う
- **退会の、`users` の行の `FOR UPDATE`**。コメントには平文のグループとコードでの参加のためとあるが、鍵の準備との競合も止めている。コメントだけを直す
- **`status` の `plain`・`switching` の件数**。B を出す前と、出した後の確かめに使う

`e2eeRules.ts` は、B の後、グループの状態を見ずに**安全な側に倒す**。グループの行の平文はいつも `E2EE_PLAINTEXT_REJECTED`、今の鍵でない値は `E2EE_GROUP_KEY_OUTDATED`、版 3 以下は `CLIENT_TOO_OLD` にする。グループの行への操作は、グループや利用者の状態によらず、`sync_operations` に中身を残さない（`SyncPushService`・`DataMergeService` は、今は状態を見て決めている）。万一、平文のグループが残っていても、平文が増えることはない。`groupEncryptionState` は、サーバーの列のとおりの状態を返し続ける。

## D5: B を始める条件と順番

1. A が本番に出てから、作成・招待・参加に問題がないことを確かめた（日は空けない。proposal の「決めたこと」1）
2. 本番の保守用の API の `status` で、`e2ee.groups` の `plain` と `switching` が**どちらも 0**。A の後に数えたものを使う（A の直前に作られた分があるかもしれないため）
3. 0 でなければ B を出さない。A のまま、準備がまだの人にアプリを開いてもらうか、オーナーに消してもらい、0 になるのを待つ。人を外す・データを書き換えることはしない
4. Preview（develop）の DB でも同じ 2 つが 0 なのを見る。残っているテスト用のグループは、アプリから消す

## D6: 戻し方

`E2EE_GROUP_ENCRYPTION` を切る手順（`rollback.md` の 1.7）は、A を出した時点で効かなくなる。1.7 を次の形に書き直す。#300 のリリース B より前に戻せないことは、そのまま残す。

| 今の本番 | 戻せる先 | 注意 |
|---|---|---|
| A | 直前のデプロイ。A の後に別のリリースを出したら、A 以降だけになる（戻せるのは直前だけなので）。それより前の動きに戻すには、直して出す | A の前に戻すと、平文のグループがまた作れるようになる。もう一度 A を出した後に、D5 の 2 を数え直す。A で作ったグループはコードが NULL だが、暗号化したグループではコードを使わないので、そのまま使える |
| B | A 以降だけ | A より前のコードは、ない列を読んで、グループの読み書きと同期が失敗する。誤って戻したら、すぐ A 以降を Promote し直す |

- **`E2EE_GROUP_ENCRYPTION` = `on` は、B が落ち着くまで Vercel に残す。** A の前のデプロイに戻してから Redeploy すると、今の環境変数が使われ、変数がないと平文のグループが作られるため
- 暗号化に問題が出たときに、新しいグループだけを止める手はなくなる。直前のデプロイに戻すか、直して出す（proposal の「決めたこと」2）
- 1.2 の revert の手順は今のまま（`schema.ts` と `migrations/` は戻さない）。A を revert するときは、列のない `schema.ts` と古いコードが合わず、ビルドが通らない。A は revert ではなく、Instant Rollback で戻してから、直して出す。このことを 1.7 に書く

## D7: 古い版のアプリ

| 送ってくるもの | A のサーバー | B のサーバー |
|---|---|---|
| 平文の名前だけの `createGroup` | 入力の誤りとして断る。画面には今と同じ「グループを作成できませんでした」 | 同じ |
| 鍵の付いた `createGroup` | 受け付ける | 同じ |
| `joinByInviteCode` | **手続きを残し、DB を見ずに、今の「招待コードが無効か、有効期限が切れています…」で断る**。消すと、古い画面に英語のエラーが出るため | 手続きがない |
| `regenerateInviteCode`・`setInviteEnabled` | 手続きがない。平文のグループの画面にしか出ないので、ふつうは呼ばれない | 同じ |
| `groupKeys.start` など切り替えの手続き | 受け付ける（A の端末も使う） | 手続きがない。端末は、平文か切り替え中のグループがあるときしか呼ばない |
| グループの行の平文 | 今までどおり `E2EE_PLAINTEXT_REJECTED`。端末が今の鍵で包み直して送る | 同じ |

- 応答から招待の 3 項目がなくなっても、古い画面は、暗号化したグループではこれを使わない
- `startAllowed` は、A では `true` を返し続ける（A とその前の端末が、切り替えを始めるかと、準備の案内を出すかに使う）
- **B を出すときに、`MIN_CLIENT_RELEASE` を A の本番の `/api/version` の `buildTime` に上げる**（proposal の「決めたこと」3）。タグを付ける前に Vercel の Production に入れると、B のデプロイから効く。A のアプリは対象にならない。A に戻しても、A は強制更新にならない

## D8: #428 との関係

- #428 の実装・リリース・archive の後に、最新の main から始める。`groups/[id]/page.tsx`・`DrizzleGroupRepository.ts`・`encryptedGroup.ts`・`accountDeletionExecution.ts`・`schema.ts`・`privacy/page.tsx`・`rollback.md` が重なる
- #428 が「使えるか」に使う `groups.migrated_at` の確かめは残す（暗号化の済んでいないグループを断る守り）。`group-agents` の仕様は変えない
- この change の `notifications` の差分は、#428 の差分の本文から作ってある。始めるときに、archive された本文と全部の MODIFIED を突き合わせる（tasks の 1.1）

## D9: テスト

- **段階 1 で、E2E の土台を先に替える。** `seed-group`・`add-group-member`・グループへの `seed-items` を使う spec を、スイッチが on のサーバーで流す `e2e/group-e2ee/` に移し、画面からの作成・メールの招待・承認（`people.ts`）に替える。DB に直接入れたグループには鍵がなく、暗号化したグループにはならないため。振る舞いは変えないので、A と別の PR にできる
  - ふだんのサーバーは、段階 1 の間は off のままにする。on にすると、残してあるコードの spec のグループが、途中で切り替わってコードが消えるため。A でスイッチがなくなると、どのサーバーも同じになる
  - 招待のメールの上限（送信元 IP ごとに 24 時間 20 通、全体で 30 通）を E2E 全体で超えうる。超えても招待は届き、メールだけが送られないので、`sent` の文を待つのはメールの spec だけにする。上限は緩めない
  - コードそのものの spec（`group-invite.spec.ts` のコードの分）は、A で消す。平文からの切り替えの spec（`group-encryption.spec.ts`）は A では残し、B で消す
- 平文のグループが要る DB のテストは、A の間は DB に直接入れて作る。B で、断ることの確かめだけを残して消す。`src/test/encryptedGroupDb.ts` は切り替えの処理で組み立てているので、B で `createEncrypted` に替える
- migration は、A を当てた DB で前の版の insert と A の insert がどちらも通ること、B を当てた DB で A と B のコードの作成・退会が通ることを確かめる

## 検討して選ばなかった案

- **1 回のリリースで消し、直後に平文のグループを数える**: 残っていたときに、読み書きできないグループを抱えて急いで戻すことになる
- **`invite_code` に乱数を書き続け、B で書くのをやめて、C で列を消す**: 本番のリリースが 1 回増えるだけで、NOT NULL を外すのと安全さは変わらない
- **準備がまだの人には、作成のボタンを押せなくする**: 理由と次にすることが分からない。確かめるのに、グループの一覧を開くたびに通信も要る
- **コードを入れた人に、新しい招待のしかたを案内する欄を残す**: 使えるコードはもう 1 つもなく、参加のシートの QR コードとメールの説明で足りる

## リスク

- しばらく開いていない端末のための処理が残り続ける。消してよい時期は、要るときに別の Issue で決める
- E2E の置き換えが、この change で一番大きい。段階 1 だけで PR を分け、確かめる中身を減らさない
