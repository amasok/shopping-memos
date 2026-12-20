# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（auth / sync）。端末の DB のテストは fake-indexeddb、Cache Storage は jsdom にないので `caches` を差し替えて確かめる。

**#295 が develop に入ってから始める。** 各段階の最初に develop を取り込む。承認された change を先に develop に取り込み、段階ごとに `feature/62-o9-offline-ux-<段階>` のブランチと PR で実装する（feature-design.md の「承認の置き方」）。archive は段階 3 の PR で行う。R3 でフラグを有効にするのは、段階 1〜3 がそろってから。

## 0. 準備

- [x] 0.1 develop（#295 を含む）を取り込み、`Header`・リストの詳細とグループの詳細のヘッダー・`BottomSheet` の形を確かめる。形が design.md の「#295 との関係」と違えば、design.md を直してから進める

## 段階 1: セッションの保持とオフラインの表示

- [x] 1.1 `src/lib/auth/__tests__/lastKnownUser.test.ts` を先に書き、`lastKnownUser.ts`（保存・読み出し・形の確かめ・消去）を作る。ログアウト・すべての端末からのログアウトの成功のあとに `clearLastKnownUser` を呼ぶところまで入れる（段階の間の develop で前の人が `"offline"` で出ないように。design の「段階の間の develop」）（auth「ログインを確かめると lastKnownUser を保存する」「形の合わない lastKnownUser は使わずに消す」）
- [x] 1.2 `src/contexts/__tests__/AuthContext.test.tsx` に D1 の表のテストを先に書き、`AuthContext` に `"offline"` と `lastKnownUser` の保存、`online` での取り直しを入れる（auth「オフラインで開き直しても lastKnownUser のユーザーとしてログイン中の表示になる」「セッションの取得が 5xx でも offline になる」「lastKnownUser がなければ offline にならない」「最後に確かめてから 30 日を過ぎた lastKnownUser では offline にならない」「フラグが false なら offline にならない」「オンラインに戻るとセッションを取り直してログイン中に戻る」「offline の間の取り直しでは loading にならない」）。`SessionRecovery` を Sync の下に置く（auth「5xx で offline になったあと同期が成功するとセッションを取り直す」）
- [x] 1.3 `DataMergeContext` のテストを先に書き、`"offline"` の間は merge を始めないようにする（auth「offline の間は merge を始めない」「offline から authenticated に戻ると merge する」）
- [x] 1.4 `src/hooks/__tests__/useConnectivity.test.ts` を先に書き、`useConnectivity` を作る（sync「navigator.onLine が false ならオフライン」「navigator.onLine が true でも同期が通信のエラーならオフライン」「セッションが offline ならオフライン」）
- [x] 1.5 `src/components/features/sync/__tests__/ConnectionBanner.test.tsx` を先に書き、オフラインの知らせを作って `Header` とリストの詳細・グループの詳細のヘッダーに置く（sync「ローカルファーストでオフラインになるとバナーが出る」「オンラインに戻るとバナーが消える」「ゲストとサーバーファーストではバナーを出さない」「リストの詳細でもバナーが出る」）
- [x] 1.6 `useOnlineOnly` と `OnlineOnlyHint` のテストを先に書き、グループの一覧・グループの詳細・設定画面のボタンに入れる（sync「オフラインではグループの作成と参加が押せない」「オフラインではグループの詳細のメンバーと招待の操作が押せない」「オフラインでは設定画面のアカウントの操作が押せない」「オンラインに戻るとグループの作成が押せる」「オフラインでも商品の追加は押せる」）

## 段階 2: 同期の状態と送れなかった変更

- [x] 2.1 `src/infrastructure/sync/__tests__/failedOperations.test.ts` を先に書き、一覧・説明・理由の文言・破棄を作る。`SyncEngine.discardFailed` のテストも足す（sync「作成の変更を破棄すると端末の行も消える」「リストの作成を破棄するとリストの商品とその操作も消える」「更新の変更を破棄するとサーバーの値に戻す」「理由がわからない拒否は一般の文言にする」）
- [x] 2.2 `SyncEngine` の競合を 1 回の同期でまとめるテストを先に書き、`SyncProvider` からトーストを出す（sync「競合でサーバーの値にすると知らせる」「サーバーの行のない競合では知らせない」「1 回の同期で競合が複数でも知らせは 1 回」）
- [x] 2.3 `SyncStatusBadge` のテストを先に書き、ホームとリストの一覧の `rightAction` に置く（sync「未送信があると未同期の件数を出す」「送信できない変更があると赤いバッジを出す」「送り終えると同期済みを出して消す」「変更がなければ何も出さない」「サーバーファーストでは同期の状態を出さない」）
- [x] 2.4 `SyncRefreshButton` のテストを先に書いて作る（sync「更新を押すと同期して最新の状態ですと知らせる」「同期の間は更新を押せない」「オフラインでは更新を押せない」「更新に失敗したら失敗を知らせる」）
- [x] 2.5 `FailedOperationsSheet` のテストを先に書いて作り、赤いバッジから開く（sync「赤いバッジを押すと送信できなかった変更の一覧が開く」「すべて破棄するとシートを閉じ赤いバッジが消える」）

## 段階 3: ログアウトの後始末とフラグの有効化

- [x] 3.1 `clearRuntimeCaches`・`cleanupUserDevice`・`countQueue` のテストを先に書いて作る（Web Lock を取ってから消す、`blocked` の 3 秒、`pendingUserDbDeletion` の消し直し）（auth「消せなかったユーザー DB を次の起動で消し直す」「再ログインしたユーザーの DB は消し直さない」）
- [x] 3.2 `AuthContext` の `logout`・`logoutAllDevices` のテストを先に書き、後始末を入れる（auth「ログアウトするとユーザー DB とランタイムキャッシュと lastKnownUser を消す」「ログアウトしてもプリキャッシュとフォントとゲスト DB は残る」「すべての端末からログアウトしても端末の後始末をする」「サーバーのログアウトに失敗したら端末の後始末をしない」「ログアウトの API が失敗したら端末の後始末をしない」「破棄の指定なしのログアウトは変更があれば後始末をしない」「ログアウトの途中はセッション切れの判定をしない」）
- [x] 3.3 違うユーザー・セッション切れのテストを先に書き、`AuthContext` と `ConnectionBanner` に入れる（auth「違うユーザーでログインすると前のユーザーの DB を消す」「同じユーザーなら DB を消さない」「同期が 401 になると再ログインの知らせを出し変更を残す」「セッションがなく未送信の変更もなければ後始末をする」「セッションがなく未送信の変更があれば残して知らせる」「フラグが false でもセッション切れの知らせを出す」「セッション切れとオフラインが両方当たるとセッション切れだけを出す」「同じユーザーで再ログインすると残っていた変更を送る」「消すを押して確かめると前の人のデータを消して知らせを閉じる」「消すの確認でやめると何も消さない」「ログイン中の 401 の知らせには消すがない」）
- [x] 3.4 `LogoutConfirmDialog` と、設定画面のログアウト・`AccountActions` のすべての端末からのログアウトのテストを先に書いて作る（auth「同期エンジンがなくてもユーザー DB の件数で確認を出す」「すべての端末からログアウトでも未送信の確認を出す」「未送信の変更があるとログアウトの前に件数を示して選ばせる」「同期してからログアウトすると送ってからログアウトする」「同期しても変更が残ればログアウトしない」「破棄してログアウトすると送らずにログアウトする」「キャンセルするとログアウトしない」「変更がなければ今の確認のダイアログを出す」）
- [x] 3.5 E2E のビルドを `NEXT_PUBLIC_LOCAL_FIRST=true` にし（`playwright.config.ts`・CI の E2E の build・`test:e2e:local`）、`e2e/offline/local-first.spec.ts` を足す（オフラインで開き直しても自分のデータが見えてバナーが出る、追加して戻すと送られて未同期が消える、グループの作成が押せない、未送信があるときのログアウトの確認）。今の E2E が true でも通ることを確かめ、落ちたものは原因を直す
- [x] 3.6 `docs/features/offline-support.md` の O9 の行・「O9 での細部」・R3 の手順（フラグを入れるのはユーザー）を書く

## 4. 確認

- [x] 4.1 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:coverage`（80% 以上）・`npm run build` が通る
- [x] 4.2 `npm run test:e2e:local` を全部流し、プロジェクトごとの件数を tester の報告に書く（フラグは true）（段階 3 の作業の環境には Docker がなく未実行。PR の本文に書き、develop に取り込む前にリーダーが流す）
- [x] 4.3 サーバーコンポーネントで `auth()`・`cookies()`・DB を読むものを足していないことを確かめる（`src/app/**` で `"use client"` のないファイルの差分）

## Workflow follow-up

- tester の結果と reviewer の LGTM がそろったら、`.claude/rules/feature-design.md` の「archive の手順」で archive してコミットする（タスクにしない）
- R3（フラグの有効化）は proposal の「リリース（R3）とフラグの有効化」の手順で、リーダーとユーザーが行う
