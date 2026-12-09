# Design: ログイン中のオフラインの仕上げ（#62 O9）

## 置き場所

クライアントだけを変える。サーバーの API・DB・Dexie の version は変えない。サーバーコンポーネントを足さない（`auth()`・`cookies()`・DB を読むサーバーコンポーネントを足すと、SW の `sm-v1-rsc` にユーザーのデータが入る。#62 のコメント）。

| 層 | 置くもの | ファイル |
|---|---|---|
| 端末の保存（lib） | `lastKnownUser` の読み書き・消去 | `src/lib/auth/lastKnownUser.ts`（新） |
| 端末の保存（lib） | ランタイムキャッシュの消去 | `src/lib/sw/clearRuntimeCaches.ts`（新。名前は `src/lib/sw/config.ts` の `CACHE_NAMES` から引く） |
| 端末の保存（lib） | 端末の後始末（ユーザー DB・キャッシュ・`lastKnownUser`） | `src/lib/auth/deviceCleanup.ts`（新。`deleteUserDb` を呼ぶ） |
| sync の infrastructure | 送信できない変更の一覧・説明・破棄 | `src/infrastructure/sync/failedOperations.ts`（新）、`SyncEngine.ts`（`discardFailed(opId)`・競合の知らせを 1 回の同期で 1 回にまとめる） |
| contexts | `status: "offline"`・`lastKnownUser`・違うユーザー・セッション切れ・後始末 | `src/contexts/AuthContext.tsx` |
| contexts | 競合のトースト、破棄、`useConnectivity` に渡す `isOnline` | `src/contexts/SyncContext.tsx` |
| contexts | `"offline"` の間に merge を始めない | `src/contexts/DataMergeContext.tsx` |
| hooks | オフラインかどうか | `src/hooks/useConnectivity.ts`（新。`useOnlineStatus` と `useSync().isOnline` と `useAuth().status` を合わせる） |
| components | `ConnectionBanner`（オフライン・セッション切れの知らせ）、`SyncStatusBadge`、`SyncRefreshButton`、`FailedOperationsSheet`、`LogoutConfirmDialog`、`OnlineOnlyHint` | `src/components/sync/`（新） |
| 画面 | バナーの置き場所 | `src/components/layouts/Header.tsx`、`src/app/lists/detail/page.tsx`・`src/app/groups/[id]/page.tsx` の独自のヘッダー |
| 画面 | バッジと更新 | `src/app/page.tsx`・`src/app/lists/page.tsx`（`Header` の `rightAction`） |
| 画面 | オンラインでしかできない操作 | `src/app/groups/page.tsx`・`src/app/groups/[id]/page.tsx`・`src/app/settings/page.tsx`・`src/components/features/settings/AccountActions.tsx`・パスキーと表示名の部品 |

依存の向き: components → hooks → contexts → infrastructure / lib。lib は React に依存しない。identity・catalog・shopping のコンテキストには触れない。

## #295 との関係

- #295 の `Header` は、ヘッダーをテーマの色（`--theme-bar`）・白い文字にし、上の safe-area を `header` の内側に足し、下の画面は 3 列の grid になる。`rightAction` は白い文字で描く前提
- `ConnectionBanner` は `Header` の `header` 要素の中、`h-14` のバーの下に置く（sticky のヘッダーと一緒に動く。safe-area はバーの上だけで、バナーには要らない）。色は控えめな黄（`bg-amber-50 text-amber-900`。テーマの帯との境目を下線で分ける）
- リストの詳細とグループの詳細の独自のヘッダーは `Header` を使わないので、同じ `ConnectionBanner` をそれぞれの `header` の中のバーの下に置く
- `SyncStatusBadge` と `SyncRefreshButton` は白い文字（`text-white`、赤のバッジは `bg-red-600 text-white`）。押せる大きさは 44×44px（#295 の戻るボタンと同じ）、`active:bg-white/20`
- `FailedOperationsSheet` は `BottomSheet` を使う（下の safe-area は #295 が入れる）
- **実装は #295 が develop に入ってから始める**。段階 1 の最初に develop を取り込む。#295 の取り込みでヘッダーの className が変わっていたら、バナーとバッジのクラスはその形に合わせる

## D1: AuthContext の状態

`authClient.useSession()` の結果（`data`・`isPending`・`error`）と `lastKnownUser` から決める。

| useSession | `lastKnownUser` | フラグ | status | user | sessionKnown |
|---|---|---|---|---|---|
| 取得中 | — | — | loading | null | false |
| ユーザーあり | — | — | authenticated | セッションのユーザー | true |
| ユーザーなし（正常な応答 or 401） | — | — | unauthenticated | null | true |
| 401 以外のエラー | あり | true | **offline** | `lastKnownUser` | false |
| 401 以外のエラー | なし、またはフラグ false | — | unauthenticated | null | false（今のまま） |

- `"offline"` は `user` があるので、`useCatalogSource` などはログイン中として扱う（`resolveCatalogMode` は `isLoggedIn: !!user`）。merge 済みの印は `user.id` で読むので、印があれば `local` になる
- `DataMergeContext` は、`status === "offline"` の間は `executeMerge` を呼ばない（通信できないので、失敗して `error` を出すだけになる）。印がなければ、merge が終わるまで `guest` のまま（今と同じ。ゲスト DB に書いたものは、オンラインに戻った後の merge で送る）
- `SyncProvider` は `user` と merge 済みでエンジンを作るので、`"offline"` でもエンジンが動き、`start()` の後の同期は通信のエラーで `isOnline: false` になる
- `isLoading` は `status === "loading"` のまま（`"offline"` は読み込み中ではない）
- `"offline"` から戻す: `window` の `online` イベントで `refetch()` する（Better Auth が自分で取り直す場合も、二重に取るだけで害はない）
- `PasskeyPrompt` などの `status === "authenticated"` を見ているところは、`"offline"` では出さないままでよい（オンラインの操作のため）。`LoginForm` の `reauth` は `sessionKnown` を見ているので、`"offline"` は今の「わからない」の扱いのまま
- `lastKnownUser` に入れるのは `id`・`name`・`email` だけ（avatar・セッションの値・トークンは入れない）。読むときは形を確かめ（文字列の 3 つ）、壊れていたら無いものとして消す

## D2: lastKnownUser と違うユーザー・セッション切れ

`AuthContext` の effect で、status の変化ごとに次を行う。

- **authenticated になった**: `lastKnownUser` が別の ID なら、先に前の ID で `cleanupUserDevice(prevId)` をしてから、新しいユーザーを保存する（後始末の完了を待ってから保存し、途中で閉じても次の起動でまた前の ID が見える）。同じ ID なら `name`・`email` が変わっていれば上書きする
- **unauthenticated が確か（sessionKnown が true）で `lastKnownUser` がある**: `getUserDb(prev.id).syncQueue.count()` を見る。0 件なら `cleanupUserDevice(prev.id)`。1 件以上なら `expiredUser` の状態にして、`ConnectionBanner` にセッション切れの知らせを出す（数は出さない。家族の別の人がゲストで見ても、前の人の変更の中身は見えない）。再ログインのボタンは `login()`
- **同期が 401**（`SyncEngine` の `sessionExpired`）: ログイン中のまま `ConnectionBanner` にセッション切れの知らせを出す。キューは残る。再ログインして同じユーザーなら、エンジンを作り直して送る（今の仕組みのまま）
- セッション切れの知らせは、オフラインの知らせより先に出す（両方当たるときは 1 つだけ）

## D3: 端末の後始末

`cleanupUserDevice(userId)`:

1. `deleteUserDb(userId)`（インスタンスを閉じて `Dexie.delete`）。ほかのタブが同じ DB を開いていると `blocked` で待つので、3 秒で待つのをやめて先に進み、localStorage の `pendingUserDbDeletion` に ID を残す。次の起動（`AuthProvider` の最初の effect）で、残っている ID の DB をもう一度消す（今のユーザーの ID は除く）
2. `clearRuntimeCaches()`: `caches` があれば `CACHE_NAMES.pages`・`rsc`・`images` を `caches.delete`。`fonts` とプリキャッシュ（Serwist の名前）は残す。`caches` がない（http のローカル・古いブラウザ）なら何もしない
3. `clearLastKnownUser()`（消すのは `userId` が一致するときだけ）

- ログアウト: 今の順（移行 → ログイン中だけの状態の消去 → `signOut()`）の後、`signOut()` の結果が成功なら `cleanupUserDevice` → `location.assign("/")`。`signOut()` が失敗したら後始末をせず例外にする（すべての端末からのログアウトと同じ。ログアウトはオンラインでしか押せない）
- すべての端末からのログアウト: `revokeSessions()` の成功の後に同じ後始末
- エンジンを止めてから消す: `SyncContext` が `engine.stop()` を返す関数（`stopSync`）を出し、後始末の前に呼ぶ（止めずに消すと、同期が DB を開き直す）

## D4: ログアウトの確認

- 設定画面の `handleLogout` が `pendingCount + failedCount` を見て、0 なら今の `ConfirmDialog`、1 以上なら `LogoutConfirmDialog` を出す
- 「同期してからログアウト」: `await sync()` の後にキューを数え直し、0 なら `logout()`。残れば閉じずに「送れなかった変更が N 件あります」を出す
- 「破棄してログアウト」: そのまま `logout()`（後始末でユーザー DB ごと消える）
- 文言（ダイアログ）: 見出し「送っていない変更があります」、本文「送っていない変更が N 件あります。ログアウトすると失われます。」

## D5: オフラインかどうか

`useConnectivity()` → `{ isOffline: boolean }`

- `!navigator.onLine`（`useOnlineStatus`）、`useSync().isOnline === false`、`useAuth().status === "offline"` のどれか
- `SyncEngine` は通信のエラー（HTTP の状態がない）で `isOnline: false`、通信が成功したら `true` にする（今の仕組み）。`navigator.onLine` が true でも通信できないとき、同期が一度失敗すればオフラインになる
- バナー・バッジ・更新・オンライン限定の無効化は、`useCatalogSource().mode === "local"` のときだけ働く（ゲストとサーバーファーストは今のまま）

## D6: オンラインでしかできない操作

- `useOnlineOnly()` → `{ disabled: boolean; hint: string | null }`。`mode === "local" && isOffline` で `disabled`、`hint` は「オンラインのときに使えます」
- 各ボタンに `disabled` を渡し、`OnlineOnlyHint`（小さな灰色の文、`aria-describedby` でボタンにつなぐ）をボタンの近くに 1 つ出す。ツールチップ（hover）はスマホで見えないので使わない
- 対象: グループの作成・参加（`groups/page.tsx`）、メンバーの削除・脱退・グループの削除・招待の有効化と無効化・招待コードの再発行（`groups/[id]/page.tsx`）、表示名の変更・パスキーの追加と削除・ログアウト・すべての端末からのログアウト（設定画面）

## D7: 同期の状態と更新

- `SyncStatusBadge` は `useSync()` の `pendingCount`・`failedCount` を見る。「同期済み」は、前の描画で `pendingCount > 0` で今 0（かつ `failedCount` 0）になったときに出し、3 秒のタイマーで消す
- `SyncRefreshButton`: `await sync()` の後、`lastSyncAt` が押す前より進んでいれば「最新の状態です」、進んでいなければ失敗のトースト（`SyncEngine.sync()` は失敗を投げずに状態に残すので、`lastSyncAt` で判断する）。`isSyncing` の間は `disabled` と回るアイコン
- 押したときの push → pull は `SyncEngine.sync()`（今の処理）

## D8: 送信できなかった変更

- `listFailedOperations(db)`: `syncQueue` の `failed` を `createdAt` の順に読み、表示の形 `{ opId, label, reason }` にする
  - `label`: 対象の名前（パッチの `name`、なければ端末の DB の行の `name`、それもなければ「（名前なし）」）＋操作（`create`「を追加」、`update`「を変更」、`delete`「を削除」、`finishShopping`「の買い物の完了」、`revertHistory`「の取り消し」）。リストの商品のチェックだけの更新は「のチェック」
  - `reason`: `lastError` の理由の値を文言にする表を持つ（`forbidden`「権限がありません」、`not_found`・`deleted`「ほかの端末で削除されています」、`list_completed`・`already_completed`「買い物が完了したリストです」、`invalid_reference`「関係するデータが見つかりません」、`invalid_patch`・入力の拒否「内容が正しくありません」、ほかは「サーバーが受け付けませんでした」）。名前・理由は React の文字として描く（HTML として入れない）
- `discardFailedOperation(db, opId)`: 1 つのトランザクションで、op を消し、`create` なら端末の行を消す（リストの作成なら、そのリストの商品のうちキューに `create` が残っていないものも消す）。そのあと `cursor` を消す
- `SyncEngine.discardFailed(opId)` が上を呼び、件数を数え直して `sync()` する。破棄は通信できないときでも端末の DB だけ先に変わる（pull はオンラインに戻ったとき）
- 完了・取り消し（O8 の複合操作）が拒否されたときの端末のカタログのずれ（offline-support.md「O8 での細部」）は、拒否のときにカーソルを捨てる今の仕組みで次の pull が全件になり、サーバーの値に戻る。破棄はキューから消すだけで足りる

## D9: 競合の知らせ

- `SyncProvider` がエンジンに `onConflict` を渡す。エンジンは 1 回の `sync()` の間の競合を数え、終わりに 1 回だけ `onConflictBatch(count)` を呼ぶ（今の `onConflict` は結果ごとに呼ぶので、エンジンにまとめる処理を足す）
- トーストは ui-feedback「トーストでの知らせ」の情報の種類（成功・失敗ではない）

## E2E とフラグ

- 今の E2E のビルドはフラグが未設定（false）。R3 で本番を true にするので、段階 3 で E2E のビルド（`playwright.config.ts` の webServer、CI の E2E の build、`scripts` の `test:e2e:local`）に `NEXT_PUBLIC_LOCAL_FIRST=true` を入れ、全部の E2E を true で回す。false の経路（切り戻し）はユニットテストで守る
- オフラインのシナリオは `e2e/offline/` に足す（本番ビルドと SW が要る）。ログインは e2e の seed を使い、`context.setOffline(true)` → 再読み込みで、ゲストに落ちずに自分のデータが見えること、追加して `setOffline(false)` で送られること、グループの作成が押せないこと、未送信があるときのログアウトの確認

## リスク

- `Dexie.delete` がほかのタブで止まる: D3 の 3 秒と、次の起動でのやり直し
- `navigator.onLine` が false なのに通信できる（まれ）: バナーが出て、オンラインの操作が押せないだけ。同期は止めない（エンジンは `online` イベントでも、書き込みの後の予約でも動く）
- セッション切れのまま別の人がログインすると、前の人の未送信の変更が消える（「ユーザーに確認すること」）
