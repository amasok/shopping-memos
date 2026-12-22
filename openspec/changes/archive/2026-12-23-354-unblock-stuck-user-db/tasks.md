# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く Scenario。1 つの PR で出す。

## 段階 1: 案内とログアウト

- [x] 1.1 `src/lib/db/versionEvents.ts` の `blocked` を「待っているもの」の集まりに替え、`src/lib/db/index.ts` の `ShoppingMemosDB.open()`・`close()` で 5 秒を測る（design の D1）。テストは `src/lib/db/__tests__/userDb.test.ts`（「blocked が来なくても 5 秒で開けなければ案内を出し開けたら消す」「ゲストの DB が開けてもユーザー DB の案内は消えない」「すぐに開ければ案内を出さない」、閉じた接続と、閉じた後の `blocked` の案内が残らないこと）と `userDb.serviceWorker.attack.test.ts`（「Service Worker の入れ替え待ちが長いと案内を出すが DB は開かない」）
- [x] 1.2 `src/lib/db/provider.tsx` の `DbBlockedNotice` の文言を替え、`src/components/ui/LoadingSpinner.tsx` の `LoadingPage` が案内の間は帯を出さないようにする。テストは `DbBlockedNotice.test.tsx`・`ui-basics.test.tsx`（「端末の DB を開けない案内が出ている間は帯を出さない」）
- [x] 1.3 `src/lib/auth/deviceCleanup.ts` に `UserDbTimeoutError` と期限の関数を作り、`countQueue` に付ける。`src/contexts/AuthContext.tsx` の `signOutWith` の `hasResetCopy` にも付ける。テストは `deviceCleanup.test.ts`・`AuthContext.cleanup.test.tsx`。セッション切れの effect は、期限切れなら `markSessionEnded`・`lockUserDevice` をする（「セッション切れで件数を数えられなければ何も消さない」、期限切れでサーバーのログアウトを呼ばないこと）
- [x] 1.4 `src/components/features/sync/LogoutConfirmDialog.tsx` の `useLogoutFlow`（`start`・`confirmCopy`・`confirmChanges`・`logoutWith`）と `handleSyncThenLogout` に期限を付け、`onError` に理由を渡し、待っている間かを返す。`src/app/settings/page.tsx`・`AccountActions.tsx`・`OnboardingView.tsx` で文を出し分け、待っている間はボタンを押せなくする。テストは `LogoutConfirmDialog.test.tsx`（「件数を数えられなければログアウトせずに案内を出す」「作り直しの写しを確かめられなければログアウトせずに案内を出す」「確認の後に写しの状態を読めなければログアウトしない」「確かめている間はログアウトのボタンを押せない」「同期してからログアウトで数え直せなければ案内を出す」）

## 段階 2: 同期のロックと後始末

- [x] 2.1 `src/lib/db/syncLock.ts` に `requestLockWithin`・`SyncLockTimeoutError` を作り、`LockManagerLike` の `request` を options 付きにする（`SyncEngine.ts` の同じ名前の型はこちらに寄せる）。`withSyncLock` の振る舞いは変えない。既存のテストの偽のロックも新しい形に合わせる
- [x] 2.2 `src/infrastructure/sync/SyncEngine.ts` の `loop`・`withLock`・`SyncEngineState`（`stuck`）を直す（D3）。テストは `SyncEngine.test.ts`（「ロックを取れなければ同期中の表示を止めて push しない」「期限の後にロックが空けばやり直しで同期する」「ロックを取った後の長い同期は打ち切らない」「端末の DB の読みが終わらなければロックを取らない」、前のバックオフの予約が残らないこと、止めた後は再試行を予約しないこと、オフラインと数えないこと）
- [x] 2.3 `src/contexts/SyncContext.tsx` の `SyncProvider` で、初回の同期の前の `stuck` を案内につなぐ。テストは `src/contexts/__tests__/` の SyncContext のテスト（「初回の同期の前にロックを取れないと案内が出る」「同期済みの端末ではロックを取れなくても案内を出さない」）
- [x] 2.4 `deviceCleanup.ts` の `cleanupUserDevice`・`retryPendingUserDbDeletion` と、`AuthContext.tsx` のセッション切れの effect を直す（D4 の 1〜5。`pendingUserDbDeletionRecheck` を足す）。テストは `deviceCleanup.test.ts`・`deviceCleanup.resetCopy.test.ts`・`AuthContext.cleanup.test.tsx`（「ロックを取れなくてもログアウトが終わり DB は残る」「ロックを取られている間は消し直さない」「ログアウトの後にほかのタブが積んだ変更は消し直しで消さない」「破棄したログアウトの消し直しは変更があっても消す」「消し直しの途中で入り直したユーザーの鍵と DB は消さない」「セッション切れの後始末を待つ間に入り直した人の鍵と DB は消さない」「待つ間に入り直したユーザーの DB は記録に入れない」「セッション切れの後始末でロックを取れなければ次の起動で数え直す」「確かめた作り直しの写しはロックを取れなくても消える」）
- [x] 2.5 E2E `e2e/auth/stuck-user-db.spec.ts` を足す。`chromium.launchPersistentContext` で 2 つのページを開く
  - c2「応答しないページがあるまま再ログインすると案内が出る」: 別のページを `for(;;)` で止める。案内が出た後の設定画面のログアウトで、ボタンの下に文が出ることも見る
  - v「古い版の接続が残っていると読み込み直しても案内が出る」: `/manifest.webmanifest` のページから、版 110 で生の接続を開いて持ち続ける
  - a2「初回の同期の前にロックを取れないと案内が出る」: 別のページで `shopping-memos-sync-<userId>` のロックを持ち続ける。ログアウトがゲストの表示まで進むことも見る
- [x] 2.6 `docs/features/offline-support.md` の「Dexie のバージョン更新」とロックの説明に、案内と期限を足す
- [x] 2.7 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run build`・`npm run test:e2e:local -- e2e/auth/stuck-user-db.spec.ts`（手元では `test:run` の代わりに、変えたファイルに関係する vitest だけを流した。全体は PR の CI に任せる）
