# Design: 共有からまとめて足す（#493）

## D1. 受け取り方

```
共有元 → OS の共有 → ブラウザが POST /share（新しい画面の移動）
  SW あり: SW が本文を読む → メモリに置く → 303 /lists/paste?from=share → 画面が SW に尋ねる → 渡して消す
  SW なし: サーバーへ届く → 本文を読まず 303 /lists/paste?from=share → 画面は「受け取れませんでした」
```

どちらも同じ URL に着くので、画面は SW の有無を分けて考えなくてよい。

### 確かめた事実

- 仕様: `POST` なら本文に値を入れて新しい画面を開き、Service Worker で読める（[Web Share Target](https://wicg.github.io/web-share-target/)）。Chrome の文書も、fetch の中で受けて 303 で移す例を載せている（[Chrome](https://developer.chrome.com/docs/capabilities/web-apis/web-share-target)）
- 送り先に出るのはホーム画面に追加した後だけ。Android の Chrome は 76 から。Safari（iOS も）と Firefox は対応していない（MDN の互換表）
- Android の Chrome が本文に入れるのは、`params` に書いた `title` と `text` だけで、`url` は使わない（Chromium の `WebApkShareTargetUtil.java`）。買うものの文は `text` に入る。件名や題名を商品にしないよう、`title` は受け取らない
- すでに入れてある端末では、manifest の変更は、アプリを開いた後、ウィンドウがすべて閉じ、充電中で Wi-Fi のときに、多くは 1〜2 日で反映される（[web.dev](https://web.dev/articles/manifest-updates)）。リリースの直後に送り先に出ないのは正しい動き
- Serwist は GET の経路だけを登録しているので、今の SW は `/share` の POST に触らず、そのままサーバーへ流れる（だから新しい処理が要る）

実機でだけ確かめられること: 共有の一覧に出ることと、実際のアプリから届く文の改行。リリースの前に Preview を Android の端末に入れて確かめる。

### SW がない・古いとき

| 場面 | 文の行き先 |
|---|---|
| ふだん・オフライン | 端末の中だけ |
| 新しい SW が更新を待っている（前の SW が `/share` を知らない） | サーバーに届く。この機能を足すリリースのときだけ。送り先に出るのは画面をすべて閉じた後で、そのとき待っている SW も有効になるので、重なりにくい |
| ブラウザのデータを消した・空き容量の不足で消された | サーバーに届く。次に画面を開くと SW が戻る |
| kill switch で SW を止めた | サーバーに届く。止めている間は manifest からも `share_target` を外す（反映は上のとおり遅れる） |
| SW の起動に失敗した | サーバーに届くことがある |

アプリのコードは本文に触れない（`request` を読まない）。ただし、ホスティングの基盤は通る。基盤が本文を記録しないことは、こちらのコードでは保証できない。

### 採らなかった案

- **GET**: 文が URL に入り、アクセスの記録と履歴に残る
- **Cache Storage・IndexedDB で渡す**: 確実に渡せるが、名前を平文で端末に置かない決まり（#299）に反し、消し忘れも起きる。受け渡しはふつう数秒で済むので、メモリに置く。失われたら共有し直せばよい
- **SW が文を暗号化して置く**: 鍵が閉じていると使えず、大きすぎる
- **SW があるときだけ manifest に `share_target` を入れる**: インストール済みの送り先は、SW が消えても残るので防げない

## D2. 置き場所

| もの | 場所 |
|---|---|
| 文を行に分ける（純粋な関数） | `src/modules/shopping/domain/services/pastedItems.ts`。名前の決まりは今の `fieldRules` を使う |
| 共有の受け箱（1 件・1 分・1 回だけ。純粋に試せる形） | `src/lib/sw/shareInbox.ts` |
| fetch と message の登録 | `src/app/sw.ts`（`serwist.addEventListeners()` より前） |
| 画面から尋ねる | 今の `src/lib/sw/ask.ts` で `navigator.serviceWorker.controller` に尋ねる（3 秒で諦める。`controller` がなければすぐ諦める） |
| サーバーの入口 | `src/app/share/route.ts`（POST だけ） |
| まとめて書く | `shoppingRepository.ts` の `addNamesToList`。今の `createList`・`createItem`・`addSnapshot` を 1 つの `writeLocal` の中で呼ぶ。暗号の処理のやり直しは今のしくみのまま |
| 画面 | `src/app/lists/paste/page.tsx` と部品 |

- 画面側の名前の照合（「リストにあります」）は、読んだリストの商品で行う。カタログとの照合は、書くトランザクションの中で行う（`useItems` は進行中のリストにある商品を除くので使えない）。比べ方は今の買い物の完了と同じ、名前の完全一致
- **「追加」を押せるか**: 今の `isStoreLoading` だけでは足りない。進行中のリストが 0 件だと、鍵が閉じていても解く値がないので、読み終えた扱いになる。追加先を読むクエリの中で、0 件のときもスコープの鍵が使えるかを確かめる（`useLists.ts` の `useList` が `sealingKey` を呼ぶのと同じ。グループは `groupSealingKey`。鍵を待っているグループで投げる `GroupKeyWaitingError` は `useStoreQuery` が受け止めないので、クエリの中で捕まえて「押せない」にする）。取り込みが終わったかは `useCatalogSource` の `awaitingMerge` で見る。終わる前はゲストの DB に書くことになり、取り込みがすでに読んだ後の分は、ログイン中の画面から見えなくなるため
- **追加先の選択**: `useStoreQuery` は、グループや store が変わった直後に前の答えを返す。読んだ一覧の `groupId` が今のスコープと合うときだけ初めの選択を決め、選択は今の一覧にあるものだけを有効にする。`addNamesToList` には画面のスコープも渡し、リストの `groupId` と違えば断る
- **Service Worker を止めているか**の判定は、`src/app/serwist/[path]/route.ts` にある式（2 つの環境変数）を `src/lib/sw/kill-switch.ts` の関数に出し、manifest と共用する。今の `isSwEnabled()` は片方しか見ない
- 上限（文 20,000 文字・100 行）は `src/shared/schemas/pasteLimits.ts` に置き、`limits.ts` からも読めるようにする（Service Worker が `limits.ts` を読み込むと、Zod が入って 10 倍以上の大きさになるため）。100 行は、キューで多くても 201 の操作になり、今の分割送信（100 件ずつ）で送れる
- 画面のクエリ `from` は `PAGE_QUERY` に足す（プリキャッシュの HTML を返すため）。文は入れない

## D3. 守り

- **勝手に足されない**: 書くのは「追加」を押したときだけ。共有の POST も、画面を開くことも、DB に触らない。画面を枠に入れて押させる手は、今の `frame-ancestors 'none'` が止める
- **ほかのサイトからの POST**: SW は、画面の移動（`mode` が `navigate`、`destination` が `document`）だけを受ける。`Sec-Fetch-Site` と `Origin` は SW からは読めず、参照元は送る側が隠せるので、共有とは見分けられない。並べるところまでは許し、断りの文を出す。サーバーの入口は Cookie を見ず何も変えないので、CSRF にならない
- **移る先**: 303 の先は固定の文字列。受け取った値から作らない
- **出し方**: React の文字の子として出す。`dangerouslySetInnerHTML`・`MemoText`・`OGPPreview` は使わない。長い名前は折り返す
- **記録**: 失敗を `console` に出すときも、文や商品の名前を含めない
- CSP は変えない（共有の移動はページの中のフォームではなく、`form-action` はすでに `'self'`）

## D4. 文が残る時間

- SW のメモリ: 画面が受け取るまで。長くて 1 分（期限のタイマーと、渡すときの時刻の両方で見る。SW が止まればその時点で消える）
- 画面: 開いている間だけ。移る・読み込み直す・ログインし直すと消える。ゲストのデータの取り込みの後や、アプリの更新（［更新］・強制更新）の読み込み直しでも消えるが、まれなので受け入れる（共有か貼り付けをやり直す）
- 追加した商品は、ほかの商品と同じ（ゲストは平文、ログイン中は暗号化）

## D5. ログインが切れているとき

今の画面と同じく、ゲストの DB に書き、次のログインで取り込む。追加先にはゲストのリストだけが出る。この画面のための特別な扱いはしない。

## D6. リリース

1 段で出す。migration はない。戻すときは、`share_target` を外すとともに `POST /share` の入口をしばらく残す（入れてある端末の送り先は、すぐには消えないため）。
