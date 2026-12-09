# Proposal: ログイン中のオフラインの仕上げ（セッションの保持・同期の状態・ログアウトの後始末）（#62 O9）

Issue: #62（https://github.com/amasok/shopping-memos/issues/62）の O9。設計の正は `docs/features/offline-support.md`（#62 が終わるまで。「UIフロー」「クライアント」の「オフライン時のセッション」「UI」、「セキュリティ」）

**状態: ユーザー承認済み（2026-12-09）。**

## Why

O7・O8 で、フラグ `NEXT_PUBLIC_LOCAL_FIRST` が true なら、ログイン中もカタログと買い物を端末の DB と同期のキューで読み書きできるようになった。しかし、まだ次の理由で本番のフラグを有効にできない（R3）。

- オフラインでアプリを開き直すと、セッションの取得が通信のエラーになり、ゲストの表示に落ちる（`AuthContext` は `authClient.useSession()` の結果をそのまま使う）。自分のデータが見えず、書いたものはゲストの DB に入る
- オフラインであること、送っていない変更が何件あるか、サーバーが受け付けなかった変更があることが、画面から分からない。手動で最新にする方法もない
- オフラインでも、グループの作成・参加などオンラインでしかできない操作が押せて、押すと失敗する
- ログアウトしても、ユーザーの DB（`ShoppingMemosDB-u-<userId>`）が端末に残る（`deleteUserDb` は定義だけで呼んでいない）。送っていない変更があっても、黙ってログアウトできる。SW のランタイムキャッシュも残る

本番は今フラグが未設定（サーバーファースト）で、ログイン中にオフラインになると追加・編集・チェック・リストの作成が失敗する。O9 を入れてから、R3 でフラグを有効にする。

## What Changes

段階に分けて実装する（tasks.md）。仕様はこの change にまとめて書く。

### 段階 1: セッションの保持とオフラインの表示

- ログイン中のユーザー `{ id, name, email }` を localStorage の `lastKnownUser` に保存する
- フラグが true のとき、セッションの取得が 401 以外のエラー（通信のエラー・5xx）で失敗し、`lastKnownUser` があれば、`AuthContext` の `status` を新しい値 `"offline"` にし、`user` を `lastKnownUser` にする（ログイン中として扱う）。オンラインに戻ったとき・前面に戻ったとき・同期が成功したときにセッションを取り直す（取り直しの途中も `"offline"` を保つ）
- 「オフラインか」を 1 つのフックで決める: `navigator.onLine` が false、同期エンジンの直近の通信が通信のエラーだった、`status` が `"offline"` のどれか
- オフラインの間、ヘッダーのすぐ下にオフラインの知らせ（offline-support.md の `OfflineBanner`。実装の名前は `ConnectionBanner`）（「オフライン — 変更はこの端末に保存されます」）を出す
- オンラインでしかできない操作（グループの作成・参加・名前の変更・脱退・削除・メンバーの削除・招待の有効化・招待コードの再発行、表示名の変更、パスキーの追加・削除、ログアウト、すべての端末からのログアウト）を、オフラインの間は押せなくし、「オンラインのときに使えます」と添える

### 段階 2: 同期の状態と送れなかった変更

- ホームとリストの一覧のヘッダーの右に `SyncStatusBadge` と手動の更新ボタンを置く
  - 未送信がある: 「未同期 N」。サーバーが受け付けなかった変更がある: 赤い「送信できない変更 N」。送り終えた直後: 「同期済み」を数秒出して消す
  - 更新ボタン: push → pull をして「最新の状態です」と知らせる。オフラインでは押せない
- 赤いバッジを押すと `FailedOperationsSheet`（ボトムシート「送信できなかった変更 N 件」）を開く。変更ごとに内容（例: 「牛乳 を追加」）と理由を出し、「破棄」で端末の値をサーバーの値に戻す
- 競合でサーバーの値に置き換えたら、「他の端末の変更を反映しました」と知らせる（`SyncEngine` の `onConflict` を、今はつないでいない）

### 段階 3: ログアウトの後始末とフラグの有効化

- ログアウト・すべての端末からのログアウトのあと、そのユーザーの DB と SW のランタイムキャッシュ（`sm-v1-pages`・`sm-v1-rsc`・`sm-v1-images`）を消し、`lastKnownUser` を消す
- 未送信・送信できない変更があるときのログアウトとすべての端末からのログアウトは、件数をユーザー DB から直接数え、確認のダイアログで「同期してからログアウト」（オンラインのときだけ）・「破棄してログアウト」・「キャンセル」を選ばせる
- 前と違うユーザーでログインしたら、前のユーザーの DB とランタイムキャッシュを消す
- セッション切れ: ゲストの表示に出す知らせには「消す」（確認のあと、前の人の端末のデータを消す）も置く。同期が 401 になったら、未送信の変更を残したまま「ログインの有効期限が切れました」と再ログインのボタンを出す。オンラインでセッションがないと確かめられたとき、未送信の変更がなければ、ログアウトと同じ後始末をする
- E2E をフラグが true のビルドで回すようにし、オフラインのシナリオを足す
- `docs/features/offline-support.md` の O9 の行と「O9 での細部」を書く

## 画面の置き場所と #295 との順序

#295（`openspec/changes/295-app-like-pwa/`、別のブランチで実装中）が、`Header`（テーマの色・白い文字・`rightAction`）・`AppLayout`・`BottomSheet`・safe-area を変える。O9 の部品はその形に合わせて置く。

- `ConnectionBanner`: `Header`（#295 で分かれる 2 つの形の両方）と、リストの詳細・グループの詳細の独自のヘッダーの中で、バーのすぐ下に置く（sticky のヘッダーと一緒にスクロールしても見える）
- `SyncStatusBadge` と更新ボタン: ホームとリストの一覧の `Header` の `rightAction`（#295 の決まりで白い文字。ボタンは #295 の `headerIconButtonClass`）
- `FailedOperationsSheet`: `BottomSheet`（#295 で下の safe-area が入る）

**O9 の実装は #295 が develop に入ったあとに始める。** 段階 1 の前に develop を取り込む。

## 影響するモード

| モード | 影響 |
|-------|------|
| ゲスト | 変わらない（バナー・バッジは出さない。オンライン限定の操作はもともとログイン中だけ） |
| サーバーファースト（フラグ false。本番の今の状態） | `lastKnownUser` は保存する（違うユーザーのログインとセッション切れの判定に使う）。セッションの保持（`"offline"`）・バナー・バッジ・オンライン限定の無効化は**行わない**（今のまま。切り戻しの経路を今と同じにする）。ログアウトの後始末（ユーザー DB・ランタイムキャッシュ・`lastKnownUser` の削除、未送信があるときの確認）、違うユーザーのログインとセッション切れの後始末は行う（drain モードでもユーザー DB を使うため） |
| ローカルファースト（フラグ true） | 上の全部 |

## Non-goals

- グループのメンバーの一覧のキャッシュ（`groupMembers`）。グループの詳細はオフラインでは今のまま（読み込めない）。別の Issue にする
- 新しいバージョンの案内（`UpdateAvailableToast`。O1 で入っている）
- 送信できない変更の「やり直し」（破棄だけにする）
- 定期的な同期・Background Sync（offline-support.md の「同期のタイミング」のとおり行わない）
- ゲストのオフラインの表示
- O9 より前の端末に、`lastKnownUser` なしで残ったユーザー DB の掃除（`indexedDB.databases()` を使うもの。別の Issue にする）
- サーバーの API・DB の変更（ない）。Dexie の version も変えない

## Impact

- 追加: `src/lib/auth/lastKnownUser.ts`・`deviceCleanup.ts`、`src/lib/sw/clearRuntimeCaches.ts`、`src/hooks/useConnectivity.ts`・`useOnlineOnly.ts`、`src/components/features/sync/ConnectionBanner.tsx`（offline-support.md の OfflineBanner。セッション切れの知らせも出す）・`SyncStatusBadge.tsx`・`SyncRefreshButton.tsx`・`FailedOperationsSheet.tsx`・`LogoutConfirmDialog.tsx`・`OnlineOnlyHint.tsx`・`SessionRecovery.tsx`、`src/infrastructure/sync/failedOperations.ts`
- 変更: `src/contexts/AuthContext.tsx`・`SyncContext.tsx`・`DataMergeContext.tsx`、`src/components/layouts/Header.tsx`、`src/app/page.tsx`・`lists/page.tsx`・`lists/detail/page.tsx`・`groups/page.tsx`・`groups/[id]/page.tsx`・`settings/page.tsx`、`src/components/features/settings/AccountActions.tsx`、パスキー・表示名の部品、`playwright.config.ts`・CI の E2E のビルド、`docs/features/offline-support.md`
- サーバーコンポーネントで `auth()`・`cookies()`・DB を読まない（読むと SW の `sm-v1-rsc` にユーザーのデータが入る。#62 のコメント）。O9 はクライアントの部品だけを足す

## リリース（R3）とフラグの有効化

O9 と、フラグの本番の有効化（R3）は同時に出す（offline-support.md「リリース手順」。O7・O8 だけを出すと、オフラインでゲストの表示に落ちる）。

1. O9 の段階 1〜3 が develop に入ったら、**ユーザーが** Vercel のプロジェクトの環境変数に `NEXT_PUBLIC_LOCAL_FIRST=true` を **Preview** で入れ、develop を再デプロイする（ビルド時に埋め込むので、入れたあとのデプロイから効く）
2. Preview で offline-support.md の「R3」のチェックリストを確かめる（機内モードでも自分のデータが見える・追加して戻すと送られる・競合・グループのボタンが押せない・未送信があるときのログアウトの確認・切り戻しの予行）
3. develop → main のリリースの PR をマージする**直前に**、**ユーザーが** 同じ変数を **Production** に入れる。入れてからマージまでの間に main を再デプロイしない（今の main のコードがフラグ true で出てしまう）
4. マージ後、本番で確かめ、家族に「オフラインでも編集できるようになりました」と案内する
- 段階 1〜3 がそろうまでの develop が、ほかの機能のリリースで main に出ても、フラグが false なので本番の振る舞いは変わらない

5. 問題が出たら、Production の変数を `false` にして前進デプロイする（同期エンジンが未送信のキューを送り切ってから、サーバーファーストに戻る）

## 決まったこと（2026-12-09 ユーザー承認）

- 前と違うユーザーでログインしたら、前のユーザーの端末の DB を消す（送っていない変更があっても消える。offline-support.md「セキュリティ」のとおり）
- セッション切れのとき、送っていない変更がなければ、端末のユーザーの DB を消す（再ログインで全部を取り直す）
- フラグが false（サーバーファースト）のときは、オフラインの表示を足さず今のまま（ゲストの表示に落ちる）にする
- オフラインではログアウトも押せない
- すべての端末からのログアウトでも、送っていない変更があれば確認を出す（端末をなくしたときに使う操作だが、その端末で押したときは変更が消えるため）
- セッション切れで送っていない変更が残ったとき、ゲストの画面に出る「ログインの有効期限が切れました」に「消す」ボタンを足す。押すと「前の人の送っていない変更を捨てる」ことを確認してから、端末のその人のデータを消し、表示を閉じる
