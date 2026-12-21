# Design: サーバーが名前で突き合わせている処理を、端末側に移す（#298）

## いまの姿（調べた結果）

Issue に挙げた処理が、いまどの経路で使われているかを分ける。本番はローカルファースト（`NEXT_PUBLIC_LOCAL_FIRST=true`）で、サーバーファーストの tRPC の書き込みは使っていない。

| 処理 | ローカルファーストの経路 | サーバーファーストの経路（tRPC） |
|------|------------------------|-------------------------------|
| 完了（`applyFinishPlan` → `selectItemsToPurchase`） | 端末で照合済み（`shoppingRepository.finishShopping`）。**サーバーが `finishShopping` の操作で名前の照合をやり直す**（`SyncPushService.finishShopping`） | `ShoppingService` の完了 |
| 取り消し（`applyRevertPlan` → `selectItemsToUnpurchase`） | 端末で照合済み。**サーバーが `revertHistory` の操作で名前の照合をやり直す** | `ShoppingService` の取り消し |
| リストと商品の削除（`deleteCatalogItemsWithList`） | 端末で照合し、商品ごとの `delete` を送る（サーバーは名前を使わない） | `ShoppingSyncService.deleteList` |
| 履歴の削除（`deleteScopedItemsByName`） | 端末で照合し、商品ごとの `delete` を送る | `shopping.deleteHistory` |
| 進行中のリストの商品を除く（`excludeItemsInActiveLists`） | 端末（`catalogQueries.ts`） | `catalog.getItems` |
| 名前での検索（`nameMatches`） | 画面にない | `catalog.getItems` の `searchText`（呼ぶ画面はない） |
| タグの並び（`sortByName`） | 端末（`catalogQueries.ts` の `byCodeUnit`） | `catalog.getTags` |
| タグのまとめ（`findOwnTagIdByName`） | **サーバー**（`sync.merge`） | 同じ |

ローカルファーストでサーバーが名前を読むのは、太字の 3 つ（完了・取り消しの操作の当て直しと、取り込みのタグのまとめ）だけ。この change はこの 3 つを名前なしにする。

## 置き場所と依存の向き

- 照合の規則は domain の純粋関数のまま（`shopping/domain/services/catalogMatch.ts`）。端末（`infrastructure/local/shoppingRepository.ts`）が使う
- ゲストのタグの付け替えの規則は、新しい純粋関数 `planGuestTagMerge`（`sync/domain/services/`）に置き、`DataMergeContext.tsx` が使う。`catalog/domain/services/tagMapping.ts`（グループの移動のタグの対応）とは目的が違うので分ける（同じ「最初の 1 つ」の規則を使う）
- サーバーの完了・取り消しの ID での書き込みは `shopping/application/services/shoppingCompletion.ts` に足し、`SyncPushService` から呼ぶ。`catalogItemScope.ts` の `markItemsPurchased`・`markItemsUnpurchased` は、もう ID とスコープの条件で書くので、そのまま使う
- sync → shopping の向きは今のまま（`SyncPushService` が `shoppingCompletion` を呼ぶ）

## D1: #85（`sourceItemId`）は先にせず、この change にも含めない

- この change で、サーバーは端末が選んだ ID を当てるだけになる。端末は名前で照合する（いまと同じ規則）。#85 がなくても、E2EE の前準備としては足りる
- #85 は「同じスコープに同じ名前の商品が複数あると、全部を書き換える」問題を直すもの。#298 の後なら、`list_items` に ID の列を 1 つ足し、端末の照合を ID に替えるだけになる（サーバーの名前の照合はもう無い）。先に #85 をすると、この change で消すサーバーの名前の照合（ID が null の行のための名前のフォールバック）まで作ることになる
- E2EE の後も、`source_item_id` は ID なので暗号化しなくてよい。#85 を後にしても難しくならない
- **推奨: #85 は #298 の後に、別の change で（要るなら）する。** ユーザーに確かめる

## D2: 完了・取り消しは、端末が選んだ ID を 1 つの操作で送り、サーバーで 1 トランザクションで当てる

**操作の形**: `finishShopping` の patch を `{ location?, itemIds: string[], checkedEntryIds: string[] }`、`revertHistory` の patch を `{ itemIds: string[] }` にする（`pushPatches.ts` の `compoundPatchSchemas`）。どちらの配列も UUID で 1000 件まで（`REQUEST_LIMITS.compoundItemIds`）。

- `itemIds` は、端末がそのトランザクションで実際に書き換えたカタログの商品の ID。完了なら購入済みにした未購入の商品、取り消しなら未購入に戻した購入済みの商品
- `checkedEntryIds` は、端末が照合に使ったチェック済みのリストの商品の ID（下の「ずれの扱い」）
- **大きさ**: UUID 1 つは JSON で 39 バイトなので、2000 個で約 78KB。ほかの操作の patch の上限（`recordBytes` の 16KB）とは別に、複合操作の patch の上限を 96KB（`REQUEST_LIMITS.compoundRecordBytes`）にする。端末のキューに積む前の確かめ（`assertWithinPushLimits`）も同じ上限で見る。1 回の push のボディ（2MB）を超えたときは、今の `SyncEngine` が要求を半分ずつに分けて送り直すので、1 つの操作が 96KB 以内なら必ず送れる
- 1000 件の理由: リストは 500 件まで作れる（`REQUEST_LIMITS.itemIds`）。取り消しは同じ名前の購入済みの商品を全部戻すので、買うたびに作られる購入済みの商品で数が増える。1000 件あれば実際の使い方では超えない。超えたら端末で完了・取り消しを断る（shopping「一度に完了・取り消しできる商品の数」）

**サーバーでの当て方**（版 2）: いまの `SyncPushService.finishShopping`・`revertHistory` の手順のうち、カタログの商品の選び方だけを替える。

1. patch の形を確かめ、リストの行をロックし、状態を確かめる（使えない・削除済み・完了済み・購入履歴でない・古い操作）。ここは今のまま（形の確かめが先なのも今のまま）。続けて、完了なら、サーバーのそのリストのチェック済みのリストの商品の ID の集まりと `checkedEntryIds` を比べ、違えば conflict（`stale`）にして何も書かない
2. `planFinishShopping`・`planRevertHistory` で、外すリストの商品とリストの状態を決める（今のまま。`checked` は名前ではないので読める）
3. カタログの商品は、`findScopedCandidatesByNames` を呼ばず、`itemIds` をそのまま `markItemsPurchased(tx, scope, itemIds, at, opTime)`・`markItemsUnpurchased(tx, scope, itemIds, opTime)` に渡す。この 2 つの WHERE に、リストのスコープ・論理削除されていない・未購入（購入済み）・購入日時の LWW の条件がもうある
4. リストの商品を外し、リストの状態を書く

すべて 1 つの操作の 1 つのトランザクションの中で行う（`SyncPushService` は 1 操作 1 トランザクション）。途中で失敗すれば全部が戻り、操作はキューに残って再送される。**これで、完了・取り消しを端末に移しても、サーバーでの原子性は今と変わらない**。端末の側も、今と同じく、カタログの商品・リスト・キューへの積み込みを 1 つの Dexie のトランザクションで行う。

**ずれの扱い**: 端末が選んだ ID と、サーバーが名前で選んだはずの商品は、端末とサーバーの行がずれているときだけ違う。

- **チェックのずれ**: 外すリストの商品はサーバーの `checked` で決め、購入済みにする商品は端末の `itemIds` で決める。ほかの端末が、完了の前に「卵」のチェックを外していると、サーバーでは卵がリストから外れるのに、カタログの卵は購入済みになり、一覧にも履歴にも出ない商品ができる。これを防ぐため、端末は照合に使ったチェック済みのリストの商品の ID（`checkedEntryIds`）を送り、サーバーの集まりと違えば conflict（`stale`）にする。名前は読まずに済む。conflict の後の端末の扱いは、今の `stale` と同じ（サーバーの行で端末のリストを上書きし、競合の知らせを出す）
- **カタログの商品のずれ**: ほかの端末が作った同じ名前の商品を、まだ pull していない場合など。端末が書き換えた商品だけが変わる。端末の画面と同じ結果になるので、こちらを正とする（今は、端末とサーバーで違う商品が購入済みになりうる）

**検討してやめた案**:
- カタログの商品ごとの `update`（`purchasedAt`）を積む: 1 つの完了が複数の操作に分かれ、途中まで当たった状態が生まれる。リストの状態の stale の判定とも組み合わせにくい
- サーバーで名前の HMAC で照合: #297 の design で、#298 で端末に移すとしてやめた。E2EE では鍵が端末にしかないので、HMAC の鍵もサーバーに置けない

**セキュリティ**: `itemIds` は信用できない入力。サーバーは、ID をリストのスコープの条件（`catalogItemScopeCondition`）付きの WHERE でしか使わない。ほかの人・入っていないグループの商品の ID を入れても書き換わらず、結果も applied で変わらない（ID の有無を漏らさない）。同じスコープの商品は、もともと利用者が sync.push の `update` で書き換えられるので、権限は広がらない。配列の長さと UUID の形は zod で確かめる。

## D3: 名前での検索と並べ替えは、端末でする（この change で作るものはない）

- 並べ替え: 端末はもう自分で並べている（商品は作成日時、タグは名前の文字コードの順。`catalogQueries.ts`）。サーバーの並び（`sortByName`）に頼っている画面はない
- 検索: 名前での検索の画面はない。`catalog.getItems` の `searchText` は、サーバーファーストの API に残っているだけで、呼ぶ画面はない。検索の画面を作るときは、端末の `queryItems` に足し、domain の `nameMatches`（`catalog/domain/services/nameSearch.ts`。純粋関数）を使う
- サーバーの `searchText` と `sortByName` と `excludeItemsInActiveLists` は、サーバーファーストの経路と一緒に消す（D6）

## D4: 古い端末との互換と段階 — 版 2 を足し（expand）、端末を切り替え、版 1 を断る（contract）

同期にはもうプロトコルの版（`SYNC_PROTOCOL_VERSION`・`SUPPORTED_SYNC_PROTOCOL_VERSIONS`）があり、対応外の版は `CLIENT_TOO_OLD` で断り、端末は同期を止めて更新を促す（`SyncEngine` の `clientTooOld`）。これを使う。

| 段階 | サーバー | 端末 | リリース |
|------|---------|------|---------|
| 1（expand） | 版 1・2 を受け付ける。版 2 の完了・取り消しは `itemIds` 必須で ID で当てる。版 1 は今のまま名前で照合 | 変えない（版 1） | A |
| 2（切り替え） | 変えない | 版 2 で送る。完了・取り消しに `itemIds` を入れる。古い形の操作を送る前に補う。取り込みのタグを端末でまとめる | B（A が本番に出てから） |
| 3（contract） | 版 2 だけ。名前の照合の経路を `SyncPushService` から外す。`sync.merge` のタグの名前のまとめをやめる | 変えない | C（B が本番に出てから） |

- **段階 1 と 2 を同じリリースにしない理由**: 版 2 を送る端末が、版 1 しか知らないサーバーに当たると `CLIENT_TOO_OLD` で同期が止まる（Vercel の Instant Rollback で A より前に戻したときなど）。A を先に出しておけば、B を戻しても A のサーバーは版 1 も受け付ける
- **版の判定は操作ではなく要求の単位**: 版 1 の要求の操作は、`itemIds`・`checkedEntryIds` があっても形だけを確かめて使わず、名前で照合する。版 2 の要求の操作は、それがなければ rejected にする。版 1 の patch が `itemIds` を受け付けるのは、B から A に戻したときや、古い JS のタブと新しい JS のタブが同じキューを使うときに、版 2 のアプリが積んだ操作を版 1 で送ることがあるため（今の patch は strict なので、そのままだと `invalid_patch` で `failed` に移り、自動では送り直されない）
- **pull の版**: pull の中身は変えない。サーバーは pull でも版 1・2 を受け付け、段階 3 で版 1 を断る（`SUPPORTED_SYNC_PROTOCOL_VERSIONS` は push と pull で共通）
- **キューに残った古い操作**: 端末を更新しても、IndexedDB のキューには更新の前に積んだ `itemIds` のない操作が残りうる（オフラインで完了してから更新した場合）。段階 2 の端末は、送る前に、端末の DB から `itemIds`・`checkedEntryIds` を補う（shopping「古い形の完了・取り消しの操作を送る前に補う」）。補った値はキューに書き戻し、再送で変わらないようにする（冪等キーの `opId` が同じでも中身がぶれないように）
  - 完了の後に端末のリストの商品は、チェック済みのものだけが残っている（未チェックは端末で消した）ので、名前はそこから取れる
  - 完了の `itemIds` は、同じ名前の商品のうち、購入日時がその操作の `clientTime` と同じもの（その完了で端末が購入済みにしたもの。端末の完了は商品の購入日時と操作の時刻に同じ時刻を使う）だけにする。取り消しの `itemIds` は、同じ名前の、端末で未購入の商品にする（その取り消しで戻したものを含み、数は増え続けない）。どちらも今のサーバーの名前の照合と同じか、それより狭い（端末が書き換えた分だけ）
  - 補うのは `SyncEngine` が送る操作を組み立てるところ（キューを読んだ直後）。Dexie の版の移行にはしない（移行の時点では、まだ pull が済まず商品がそろっていないことがあるため）
- **古い端末**: 段階 3 の後に版 1 で同期した端末は `CLIENT_TOO_OLD` で止まり、更新を促される。更新の後は段階 2 の端末として、キューの古い操作を補って送る。キューは消えない
- **段階 3 を待つ長さ**: 同期の決まり（offline-support.md の「新旧クライアントの混在」、`sync.ts` の版のコメント）は「現在と 1 つ前の版を、少なくとも 30 日間受け付ける」。はじめはこれに従い、B が本番に出てから 30 日待つ予定だった。待つのは古い端末が残っているかもしれないためで、全員がログインし直した（版 2 の端末になった）ことをユーザーが確かめたので、2026-12-22 に待ちを外し、待たずに C を出す
- **DB の変更はない**: どの段階も migration はない。リリースは通常の手順（`team-operation.md`）

## D5: 取り込みのタグのまとめを端末でする

いまは、サーバーが `sync.merge` の中で、自分の個人のタグ（`user_id` が自分・`group_id` が NULL）を読んで名前の Map を作り、ゲストのタグを同じ名前のものにまとめている。取り込みはいつも個人のデータに入る（`DataMergeContext` は `targetGroupId` を渡さない）。

**端末の手順**（段階 2）:

1. ゲストのデータを読んだ後、送る前に、自分の個人のタグを読む（読み方は下の選択肢）
2. `planGuestTagMerge(guestTags, ownTags)` で、ゲストのタグごとに「送る」か「既存の ID に付け替える」かを決める。自分のタグの名前を先に、ゲストのタグを並びの順に見て、名前ごとに最初の ID を使う
3. 付け替えるタグは送らず、既存の `applyTagIdMappings` で、商品・リストの商品の `tagIds` を付け替えてから、今のまま分けて送る
4. 送らなかったタグは、取り込みの結果では「取り込めた」と同じに扱い、ゲストの DB から消す（`collectFailedIds` の数え方に入れない）。取り込めなかったレコードを `pendingMerge` に移すときは、付け替えた後の `tagIds` で残す（付け替える前の ID は送らなかったタグを指していて、次の取り込みでサーバーにないタグとして関連が黙って落ちるため）
5. 自分のタグを読むのに失敗したら、`sync.merge` を呼ばずに取り込みを失敗にする（いまの取り込みの失敗と同じく、ゲストのデータは消さず、次のログインでやり直す）

**分割送信のやり直し**: 前の取り込みで途中まで作ったゲストのタグは、サーバーに同じ ID で残っている。やり直しでは自分のタグとして読めるので、同じ ID への付け替え（実質そのまま）になり、二重には作らない。

**自分のタグの読み方（ユーザーに確かめる）**:
- (a) **推奨**: 取り込みの前に、今ある `catalog.getTags`（個人の範囲）を呼ぶ。足すものが少ない。E2EE の後も、返る名前を端末で復号すればそのまま使える。サーバーファーストを消すとき（#62 O11）に、この手続きは消さずに残す
- (b) ログインの流れを「初回の pull → 取り込み」の順に替え、ユーザー DB のタグで突き合わせる。サーバーの手続きに頼らないが、`SyncEngine` は取り込みの後に作る今の決まり（offline-support.md）を崩すので、変更が大きい

**段階 3 のサーバー**: `DataMergeService` から `findOwnTagIdByName`・`rememberOwnTag` と名前の Map を消し、届いたタグをそのまま取り込む（ID の重なりの扱い `createTagWithNewId` は今のまま）。段階 3 の後に、更新していない古い端末が取り込むと、初期タグ（食品・日用品・エンタメ）が二重にできうる。`sync.merge` には版がなく、取り込みは同期より先に動くので、`CLIENT_TOO_OLD` で止めると取り込みが毎回失敗するだけになる。二重のタグは利用者が消せるので、断らずに受け付ける（低いリスクとして受け入れる）。

## D6: サーバーファーストの tRPC の名前の照合は、この change では触らない

- tRPC の完了・取り消し・履歴の削除・リストと商品の削除・`catalog.getItems` の除外と検索・`catalog.getTags` の並びは、フラグが false のときだけ使う経路。#62 O11 で、サーバーファーストの分岐ごと消す予定（offline-support.md）
- #297 のサーバーでの暗号化のうちは、サーバーが復号して名前を比べられるので、今のまま動く
- E2EE（#299）では、サーバーファーストはそもそも動かない（画面に出す名前をサーバーが読めない）。そのため、**#299 の前に O11 を済ませる**ことを、#299 の依存に足す
- **推奨: この change では触らず、O11 で消す。** ほかの選択肢は、(b) この change の段階 3 で tRPC の経路も消す（O11 の一部を先にやることになり、specs の tRPC の Scenario を大きく書き換える）、(c) tRPC も ID を受け取る形にする（消す予定の経路に手を入れることになる）。ユーザーに確かめる
- MCP（#304）は、#299 で決めた鍵の預け入れで、要求の間だけサーバーが平文を読める。名前の照合が要るときは、domain の純粋関数（`catalogMatch.ts`・`nameSearch.ts`）を、その要求の中で使えばよい。この change で残すものはない

## テストの方針

- domain: `planGuestTagMerge` の単体テスト
- サーバー: `SyncPushService` の版 2 の完了・取り消しは `*.db.test.ts`（スコープ・削除済み・LWW・重なり・上限・途中の失敗のロールバック）。版 1 のときの名前の照合は、段階 1・2 の間だけ既存のテストで守り、段階 3 で版 1 のテストを `CLIENT_TOO_OLD` のテストに替える
- 端末: `shoppingRepository` の完了・取り消しが積む `itemIds`、`SyncEngine` の古い形の操作の補い（補った値をキューに書き戻すこと）、`DataMergeContext` の付け替えと、タグを読めないときに何も送らないこと
- 「同期と取り込みのサーバーの処理は名前の照合を使わない」: `src/modules/sync/` のテストでないソースの import を読むテスト（#297 の `encryptedColumns.test.ts` と同じやり方）。禁じるのは、名前で照合する `findScopedCandidatesByNames`・`deleteScopedItemsByName`・`deleteCatalogItemsWithList`・`selectItemsToPurchase`・`selectItemsToUnpurchase`・`selectItemsToDeleteWithList` と、その中で名前を照合する `applyFinishPlan`・`applyRevertPlan`。ID で当てる関数は `applyFinishPlanByIds`・`applyRevertPlanByIds` と別の名前にする。段階 3 で通る
- E2E: ローカルファーストの完了・取り消し（今ある E2E）がそのまま通ること。取り込み（`DataMergeContext`）の E2E がそのまま通ること

## リスク

- **端末とサーバーの行のずれ**: D2 の「ずれの扱い」のとおり、端末が書き換えた商品だけが変わる。いまより結果は端末の画面に近くなる
- **古い操作の補いの近似**: 補いは今のサーバーの規則（状態を問わず同じ名前）と同じ結果になる。端末の商品が pull しきれていないと漏れうるが、補うのは更新の前に積んだ操作だけで、一度きり
- **段階 3 の後の古い端末の取り込み**: 初期タグが二重になりうる（D5）
- **1000 件の上限**: 1 つの完了・取り消しで 1000 を超える商品を書き換えると端末で断る。実際の使い方では起きない想定
- **チェックのずれの conflict**: ほかの端末でチェックを変えた直後の完了は conflict になり、利用者は完了をやり直す（今の `stale` と同じ扱い）
