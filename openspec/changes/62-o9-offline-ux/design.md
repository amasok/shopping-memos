# Design: ログイン中のオフラインの仕上げ（#62 O9）

## 置き場所

クライアントだけを変える。サーバーの API・DB・Dexie の version は変えない。サーバーコンポーネントを足さない（`auth()`・`cookies()`・DB を読むサーバーコンポーネントを足すと、SW の `sm-v1-rsc` にユーザーのデータが入る。#62 のコメント）。

| 層 | 置くもの | ファイル |
|---|---|---|
| 端末の保存（lib） | `lastKnownUser` の読み書き・消去 | `src/lib/auth/lastKnownUser.ts`（新） |
| 端末の保存（lib） | ランタイムキャッシュの消去 | `src/lib/sw/clearRuntimeCaches.ts`（新。名前は `src/lib/sw/config.ts` の `CACHE_NAMES` から引く） |
| 端末の保存（lib） | 端末の後始末（ユーザー DB・キャッシュ・`lastKnownUser`）と消し直し、ユーザー DB のキューの件数 | `src/lib/auth/deviceCleanup.ts`（新。`deleteUserDb` を呼ぶ） |
| sync の infrastructure | 送信できない変更の一覧・説明・破棄 | `src/infrastructure/sync/failedOperations.ts`（新）、`SyncEngine.ts`（`discardFailed(opId)`・置き換えた競合を 1 回の同期で 1 回にまとめる） |
| contexts | `status: "offline"`・`lastKnownUser`・違うユーザー・セッション切れ・ログアウトと後始末 | `src/contexts/AuthContext.tsx` |
| contexts | 競合のトースト、破棄 | `src/contexts/SyncContext.tsx` |
| contexts | `"offline"` の間に merge を始めない | `src/contexts/DataMergeContext.tsx` |
| hooks | オフラインかどうか、オンライン限定 | `src/hooks/useConnectivity.ts`・`src/hooks/useOnlineOnly.ts`（新） |
| components | `ConnectionBanner`（オフライン・セッション切れの知らせ）、`SyncStatusBadge`、`SyncRefreshButton`、`FailedOperationsSheet`、`LogoutConfirmDialog`、`OnlineOnlyHint`、`SessionRecovery`（描画なし） | `src/components/features/sync/`（今の `DataMergeStatus` と同じ場所） |
| 画面 | バナーの置き場所 | `src/components/layouts/Header.tsx`、`src/app/lists/detail/page.tsx`・`src/app/groups/[id]/page.tsx` の独自のヘッダー |
| 画面 | バッジと更新 | `src/app/page.tsx`・`src/app/lists/page.tsx`（`Header` の `rightAction`） |
| 画面 | オンラインでしかできない操作・ログアウトの確認 | `src/app/groups/page.tsx`・`src/app/groups/[id]/page.tsx`・`src/app/settings/page.tsx`・`src/components/features/settings/AccountActions.tsx`・パスキーと表示名の部品 |

依存の向き: components → hooks → contexts → infrastructure / lib。lib は React に依存しない。identity・catalog・shopping のコンテキストには触れない。Provider の並びは Auth > DataMerge > Sync（`src/app/providers.tsx`）のままで、`AuthContext` から `useSync()` は使わない。同期の状態を見てセッションを取り直すのは、Sync の下に置く `SessionRecovery`（D1）。

## #295 との関係

- #295 の `Header` は、テーマの色（`--theme-bar`）・白い文字・上の safe-area を内側に足す形になり、タブの画面と下の画面で 2 つの `return` に分かれる。見た目は `src/components/layouts/headerStyles.ts` の `headerShellClass`・`headerIconButtonClass` で、独自のヘッダーと共有する
- `ConnectionBanner` は、`Header` の 2 つの形の両方で、`header` 要素の中の `h-14` のバーの下に置く（sticky のヘッダーと一緒に動く。safe-area はバーの上だけ）。色は控えめな黄（`bg-amber-50 text-amber-900`）
- リストの詳細とグループの詳細の独自のヘッダー（`headerShellClass`）にも、同じ `ConnectionBanner` をバーの下に置く
- `SyncRefreshButton` は `headerIconButtonClass`（44×44px・白い文字・押したときの反応）。`SyncStatusBadge` は白い文字の小さな文、赤は `bg-red-600 text-white` の押せるボタン（高さ 44px の押せる範囲）
- `FailedOperationsSheet` は `BottomSheet` を使う（下の safe-area は #295 が入れる）
- **実装は #295 が develop に入ってから始める**。段階 1 の最初に develop を取り込み、形が違えばこの節を直してから進める

## D1: AuthContext の状態

`authClient.useSession()` の結果（`data`・`isPending`・`error`）と `lastKnownUser`、前の状態から決める。

| useSession | `lastKnownUser` | フラグ | 前の状態 | status | user | sessionKnown |
|---|---|---|---|---|---|---|
| 取得中 | あり | true | offline | **offline**（保つ） | `lastKnownUser` | false |
| 取得中 | — | — | ほか | loading | null | false |
| ユーザーあり | — | — | — | authenticated | セッションのユーザー | true |
| ユーザーなし（正常な応答 or 401） | — | — | — | unauthenticated | null | true |
| 401 以外のエラー | あり | true | — | **offline** | `lastKnownUser` | false |
| 401 以外のエラー | なし、またはフラグ false | — | — | unauthenticated | null | false（今のまま） |

- Better Auth は取り直すときに `data` が null なら `isPending` を true にする。`"offline"` の間は `data` が null なので、前の状態（ref）が `"offline"` なら取り直しの途中も `"offline"` を保つ。保たないと、取り直しのたびに `user` が null になり、同期エンジンが作り直され、`isMergeCompleted` が false に戻って書き込みがゲスト DB に入る
- `"offline"` は `user` があるので、`useCatalogSource` などはログイン中として扱う（`resolveCatalogMode` は `isLoggedIn: !!user`）。merge 済みの印があれば `local` になる
- `DataMergeContext` は、`status === "offline"` の間は `executeMerge` を呼ばず、merge の試みの印（`mergeAttempted` の ref）も立てない。`"authenticated"` に戻ったら、いつものとおり merge する
- `SyncProvider` は `user` と merge 済みでエンジンを作るので、`"offline"` でもエンジンが動き、同期は通信のエラーで `isOnline: false` になる
- `isLoading` は `status === "loading"` のまま
- `"offline"` から戻す取り直し（`refresh()`）: `AuthContext` が `window` の `online` と `visibilitychange`（前面に戻った）で呼ぶ。加えて、Sync の下の `SessionRecovery` が、`status === "offline"` の間に `useSync().lastSyncAt` が変わったら（同期が成功した）呼ぶ。5xx やキャプティブポータルで `navigator.onLine` が true のまま `"offline"` に入ったときに抜けるため。Better Auth が自分で取り直す場合と重なっても、二重に取るだけ
- `PasskeyPrompt` などの `status === "authenticated"` を見ているところは、`"offline"` では出さないまま。`LoginForm` の `reauth` は `sessionKnown` を見ているので、`"offline"` は今の「わからない」の扱いのまま
- `lastKnownUser` に入れるのは `id`・`name`・`email` と、最後にオンラインでセッションを確かめた時刻 `verifiedAt`（epoch ミリ秒）だけ（avatar・セッションの値・トークンは入れない）。`verifiedAt` はセッションの取得の結果（`data`）が変わるたびに書き直す（ページの読み込み・セッションの延長。Better Auth は中身が同じ取り直しでは `data` を差し替えないので、`verifiedAt` が古く残ることがあるが、`"offline"` に入れる期間が短くなる側なので安全）
- 読むときは形を確かめ、壊れていたら無いものとして消す。`id` は DB 名（`ShoppingMemosDB-u-<id>`）・Web Lock 名・`pendingUserDbDeletion` に使うので、1〜64 文字の英数字と `-`・`_` だけを受け付ける（今の ID は `randomUUID()`）。`name` は 200 文字まで、`email` は 320 文字までの文字列。`verifiedAt` は有限の数で、今より 5 分を超えて先なら壊れているとみなす。保存するときも同じ確かめをし、合わなければ保存しない
- `"offline"` に入れるのは、`verifiedAt` から **30 日** 以内のときだけ。ログインの有効期限は 30 日で、使うたび（1 日に 1 回まで）に延びるので、最後に確かめた時刻から 30 日を過ぎたセッションは、サーバーでも必ず切れている。30 日を過ぎた `lastKnownUser` は `"offline"` には使わないが、消さずに残す（違うユーザーのログイン・セッション切れの後始末に ID を使う。段階 3）

## D2: lastKnownUser と違うユーザー・セッション切れ

`AuthContext` の effect で、状態の変化ごとに次を行う。ログアウト・すべての端末からのログアウトの途中は、ref（`loggingOut`）でこの effect を止める（`signOut()` のあとすぐ `unauthenticated` が確かになり、後始末と同時に走って、消した DB を作り直すため）。

- **authenticated になった**: `lastKnownUser` が別の ID なら、先に前の ID で `cleanupUserDevice(prevId)` をしてから、新しいユーザーを保存する（後始末の完了を待つ。途中で閉じても、次の起動でまた前の ID が見える）。同じ ID なら `name`・`email` が変わっていれば上書きする。`pendingUserDbDeletion` からこの ID を外す
- **unauthenticated が確か（sessionKnown が true）で `lastKnownUser` がある**: `Dexie.exists(userDbName(prev.id))` が false なら `clearLastKnownUser()` だけ。DB があれば `countQueue(prev.id)`（キューの全件）を見る。0 件なら `cleanupUserDevice(prev.id)`。1 件以上なら `expiredUser` の状態にして、`ConnectionBanner` にセッション切れの知らせを出す（数は出さない。家族の別の人がゲストで見ても、前の人の変更の中身は見えない）。再ログインのボタンは `login()`。この場合だけ「消す」ボタンも置く。押したら `ConfirmDialog`（見出し「送っていない変更を捨てますか」、本文「前にログインしていた人の、送っていない変更を捨てます。元に戻せません。」、確かめるボタン「捨てる」・danger）を出し、確かめたら `cleanupUserDevice(prev.id)` をして `expiredUser` を空にする（知らせが閉じる）
- **同期が 401**（`SyncEngine` の `sessionExpired`。full でも drain でも）: ログイン中のまま `ConnectionBanner` にセッション切れの知らせを出す。キューは残る。`SyncContext` の値を `ConnectionBanner` が直接読む（`AuthContext` は介さない）
- セッション切れの知らせは、オフラインの知らせより先に出す（両方当たるときは 1 つだけ）。セッション切れの知らせはモードに関わらず出す（ゲストの表示・フラグ false でも）。オフラインの知らせは D5 のとおり `local` だけ

## D3: 端末の後始末

`cleanupUserDevice(userId)`:

1. Web Lock `shopping-memos-sync-<userId>`（同期エンジンと同じ名前）を取って、同期の途中（ほかのタブを含む）が終わるのを待つ。`navigator.locks` がなければ待たない
2. ロックの中で `deleteUserDb(userId)`（インスタンスを閉じて `Dexie.delete`）。閉じたあとは、このタブのエンジンが動いても `DatabaseClosedError` で止まり、DB を作り直さない。ほかのタブは `versionchange` で読み込み直す（`src/lib/db/versionEvents.ts`）。`blocked` で 3 秒を過ぎたら待つのをやめ、localStorage の `pendingUserDbDeletion` に ID を足す
3. `clearRuntimeCaches()`: `caches` があれば `CACHE_NAMES.pages`・`rsc`・`images` を `caches.delete`。`fonts` とプリキャッシュ（Serwist の名前）は残す。`caches` がなければ何もしない
4. `clearLastKnownUser(userId)`（ID が一致するときだけ消す）

消し直し: `AuthProvider` の最初の effect で、`pendingUserDbDeletion` の ID のうち `lastKnownUser` の ID **以外**の DB を消し、消せた ID を記録から外す。`lastKnownUser` の ID は、そのユーザーが authenticated になったら記録から外す（D2）。こうすると、A のログアウトで残った記録が、A の再ログインのあとの未送信の変更を消さない。

- ログアウト `logout({ discard })`: `countQueue(userId)` が 1 以上で `discard` が true でなければ、何もせずに例外（`UnsentChangesError`）にする。続けるなら、`loggingOut` を立て、今の順（移行 → ログイン中だけの状態の消去 → `signOut()`）。`signOut()` の結果が失敗なら後始末をせず例外。成功なら `cleanupUserDevice` → `location.assign("/")`
- すべての端末からのログアウト `logoutAllDevices({ discard })`: 同じ件数の確かめのあと、`revokeSessions()` の成功の後に同じ後始末
- 「O9 より前の端末に、`lastKnownUser` なしで残ったユーザー DB」は消さない（Non-goals。`indexedDB.databases()` での掃除は別の Issue）

## D4: ログアウトの確認

- 設定画面のログアウトと `AccountActions` のすべての端末からのログアウトは、押したら `countQueue(user.id)`（ユーザー DB のキューの全件。`pending`・`inflight`・`failed`）を直接数える。エンジンの `pendingCount` は使わない（エンジンがない・数え終わっていないと 0 になる）
- 0 なら今の確認（`ConfirmDialog`）、1 以上なら `LogoutConfirmDialog`（見出し「送っていない変更があります」、本文「送っていない変更が N 件あります。ログアウトすると失われます。」）
- 「同期してからログアウト」: `await sync()` の後に `countQueue` で数え直し、0 なら `logout({ discard: false })`（または `logoutAllDevices`）。残れば閉じずに「送れなかった変更が N 件あります」を出す。エンジンがないときは同期できないので、このボタンは出さない
- 「破棄してログアウト」: `logout({ discard: true })`（後始末でユーザー DB ごと消える）

## D5: オフラインかどうか

`useConnectivity()` → `{ isOffline: boolean }`

- `!navigator.onLine`（`useOnlineStatus`）、`useSync().isOnline === false`、`useAuth().status === "offline"` のどれか
- `SyncEngine` は通信のエラー（HTTP の状態がない）で `isOnline: false`、同期が成功したら `true` にする（今の仕組み）
- オフラインの知らせ・バッジ・更新・オンライン限定の無効化は、`useCatalogSource().mode === "local"` のときだけ働く（ゲストとサーバーファーストは今のまま）。セッション切れの知らせは D2 のとおりモードに関わらない

## D6: オンラインでしかできない操作

- `useOnlineOnly()` → `{ disabled: boolean; hint: string | null }`。`mode === "local" && isOffline` で `disabled`、`hint` は「オンラインのときに使えます」
- 各ボタンに `disabled` を渡し、`OnlineOnlyHint`（小さな灰色の文、`aria-describedby` でボタンにつなぐ）を近くに 1 つ出す。ツールチップ（hover）はスマホで見えないので使わない
- 対象: グループの作成・参加（`groups/page.tsx`）、名前の変更（`identity.updateGroup`）・メンバーの削除・脱退・グループの削除・招待の有効化と無効化・招待コードの再発行（`groups/[id]/page.tsx`）、表示名の変更・パスキーの追加と削除・ログアウト・すべての端末からのログアウト（設定画面）
- グループの詳細（`/groups/[id]`）はプリキャッシュされず、メンバーのキャッシュもないので、オフラインでは開けない。押せなくするのは、開いたあとにオフラインになったとき

## D7: 同期の状態と更新

- `SyncStatusBadge` は `useSync()` の `pendingCount`・`failedCount` を見る。「同期済み」は、前の描画で `pendingCount > 0` で今 0（かつ `failedCount` 0）になったときに出し、3 秒のタイマーで消す
- `SyncRefreshButton`: `await sync()` の後、`lastSyncAt` が押す前の値から**変わっていれば**「最新の状態です」、変わっていなければ失敗のトースト（`SyncEngine.sync()` は失敗を投げずに状態に残す。時計のずれの補正で値が戻ることがあるので、大小では比べない）。`isSyncing` の間は `disabled` と回るアイコン

## D8: 送信できなかった変更

- `listFailedOperations(db)`: `syncQueue` の `failed` を `createdAt` の順に読み、表示の形 `{ opId, label, reason }` にする
  - `label`: 対象の名前（パッチの `name`、なければ端末の DB の行の `name`、それもなければ「（名前なし）」）＋操作（`create`「を追加」、`update`「を変更」、`delete`「を削除」、`finishShopping`「の買い物の完了」、`revertHistory`「の取り消し」）。リストの商品のチェックだけの更新は「のチェック」
  - `reason`: `lastError` の理由の値を固定の表で文言にする（`forbidden`「権限がありません」、`not_found`・`deleted`「ほかの端末で削除されています」、`list_completed`・`already_completed`「買い物が完了したリストです」、`invalid_reference`「関係するデータが見つかりません」、`invalid_patch`・入力の拒否「内容が正しくありません」、ほかは「サーバーが受け付けませんでした」）。`lastError` の文字列そのものは出さない。名前は React の文字として描く（HTML として入れない）
- `discardFailedOperation(db, opId)`: 1 つのトランザクション（`syncQueue`・対象のテーブル・`meta`）で次を行う
  1. 同じ対象（entity と entityId）の操作をキューから全部消す（作成が failed のあとに積まれた update など。残すと `not_found` でまた failed になる）
  2. 作成の変更なら、端末の行を消す。リストなら、そのリストの商品の行と、それらの操作も全部消す
  3. `cursor` を消す（次の pull を最初から取り、端末の値をサーバーの値に戻す）
- `SyncEngine.discardFailed(opId)` が上を呼び、件数を数え直して `sync()` する。オフラインでも端末の DB は先に変わる
- 完了・取り消し（O8 の複合操作）が拒否されたときの端末のカタログのずれ（offline-support.md「O8 での細部」）は、拒否のときにカーソルを捨てる今の仕組みで次の pull が全件になり、サーバーの値に戻る

## D9: 競合の知らせ

- エンジンは、1 回の `sync()` の間に、サーバーの行で端末の行を置き換えた `conflict` だけを数え（今の `onConflict` はサーバーの行のない `conflict` でも呼ばれる。`SyncEngine.ts` の `applyPushResults` の最後）、終わりに 1 以上なら 1 回だけ `onConflictBatch(count)` を呼ぶ
- `SyncProvider` がそれでトーストを出す（ui-feedback「トーストでの知らせ」の情報の種類）

## E2E とフラグ

- 今の E2E のビルドはフラグが未設定（false）。R3 で本番を true にするので、段階 3 で E2E のビルド（`playwright.config.ts` の webServer、CI の E2E の build、`test:e2e:local`）に `NEXT_PUBLIC_LOCAL_FIRST=true` を入れ、全部の E2E を true で回す。false の経路（切り戻し）はユニットテストで守る
- オフラインのシナリオは `e2e/offline/` に足す（本番ビルドと SW が要る）。ログインは e2e の seed を使い、`context.setOffline(true)` → 再読み込みで、ゲストに落ちずに自分のデータが見えること、追加して `setOffline(false)` で送られること、グループの作成が押せないこと、未送信があるときのログアウトの確認

## 段階の間の develop

- 段階 1 の時点で、ログアウトのときの `lastKnownUser` の消去（`clearLastKnownUser`）だけは入れる。入れないと、フラグを true にした develop で、ログアウトしたあとにオフラインで開くと前の人が `"offline"` で表示される
- 段階 1〜3 がそろうまでは、フラグが false なら本番の振る舞いは変わらない（`"offline"`・バナー・バッジは `local` だけ。ログアウトの後始末は段階 3）。その間にほかの機能のリリースで main に出ても安全

## リスク

- `Dexie.delete` がほかのタブで止まる: D3 の 3 秒と、次の起動での消し直し
- B がログインした直後に、前に A でいた別のタブのエンジンが B の Cookie で同期する隙: D3 の Web Lock と `versionchange` での読み込み直しで、ほぼ防ぐ。サーバー側で期待するユーザーを確かめる仕組みは別の Issue
- `navigator.onLine` が false なのに通信できる（まれ）: バナーが出て、オンラインの操作が押せないだけ。同期は止めない
- セッション切れのまま別の人がログインすると、前の人の未送信の変更が消える（proposal の「決まったこと」）
