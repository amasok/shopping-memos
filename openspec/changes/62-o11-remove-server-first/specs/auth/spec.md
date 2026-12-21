## MODIFIED Requirements

### Requirement: lastKnownUser の保存

システムは、ログイン中だと確かめたユーザーの `{ id, name, email }` を localStorage の `lastKnownUser` に保存しなければならない（MUST）。保存するときは、最後にオンラインで確かめた時刻も持たせる。オフラインのセッションの保持・違うユーザーのログイン・セッション切れの判定に使う。

#### Scenario: ログインを確かめると lastKnownUser を保存する
- **WHEN** セッションの取得がユーザーを返す
- **THEN** localStorage の `lastKnownUser` に、そのユーザーの `id`・`name`・`email` と確かめた時刻 `verifiedAt` が入る（ほかの値は入れない）

#### Scenario: 形の合わない lastKnownUser は使わずに消す
- **WHEN** localStorage の `lastKnownUser` の `id` が 1〜64 文字の英数字と `-`・`_` でない、または `name`・`email`・`verifiedAt` の形が合わない
- **THEN** 無いものとして扱い、localStorage から消す

### Requirement: ログアウトのときの端末の後始末

システムは、ログアウトとすべての端末からのログアウトが成功したら、ログイン中だけの状態に加えて、そのユーザーの DB（`ShoppingMemosDB-u-<userId>`）・SW のランタイムキャッシュ（`sm-v1-pages`・`sm-v1-rsc`・`sm-v1-images`）・`lastKnownUser` を消してから、ゲストに戻さなければならない（MUST）。プリキャッシュ（アプリシェル）とフォントのキャッシュは残す。ゲスト DB と、ほかのアカウントの `pendingMerge` には触れない。サーバーのログアウトが失敗したら、端末の後始末をしない。ユーザー DB を消せなかったとき（ほかのタブが開いているなど）は、ID を `pendingUserDbDeletion` に残し、次の起動で消し直す。ただし `lastKnownUser` のユーザーの DB は消し直さず、そのユーザーがログインを確かめたら記録から外す。

#### Scenario: ログアウトするとユーザー DB とランタイムキャッシュと lastKnownUser を消す
- **WHEN** ユーザー A でログイン中に、ログアウトする
- **THEN** A のユーザー DB、`sm-v1-pages`・`sm-v1-rsc`・`sm-v1-images` のキャッシュ、`lastKnownUser` が消えている

#### Scenario: ログアウトしてもプリキャッシュとフォントとゲスト DB は残る
- **WHEN** ログアウトする
- **THEN** プリキャッシュとフォントのキャッシュ、ゲスト DB、ほかのアカウントの `pendingMerge` は残る

#### Scenario: すべての端末からログアウトしても端末の後始末をする
- **WHEN** ユーザー A でログイン中に、すべての端末からログアウトする
- **THEN** A のユーザー DB、ランタイムキャッシュ、`lastKnownUser` が消えている

#### Scenario: サーバーのログアウトに失敗したら端末の後始末をしない
- **WHEN** すべての端末からのログアウトの API が失敗する
- **THEN** ユーザー DB と `lastKnownUser` は残り、失敗を知らせる

#### Scenario: ログアウトの API が失敗したら端末の後始末をしない
- **WHEN** ログアウトで `signOut()` が失敗する
- **THEN** ユーザー DB と `lastKnownUser` は残り、失敗を知らせる

#### Scenario: 消せなかったユーザー DB を次の起動で消し直す
- **WHEN** `pendingUserDbDeletion` にユーザー A の ID が残り、`lastKnownUser` がないか別のユーザーの状態で起動する
- **THEN** A のユーザー DB が消え、記録から A が外れる

#### Scenario: 再ログインしたユーザーの DB は消し直さない
- **WHEN** `pendingUserDbDeletion` にユーザー A の ID が残ったまま、A でログインを確かめる
- **THEN** 記録から A が外れ、A のユーザー DB は消されない

## REMOVED Requirements

### Requirement: オフラインのときのセッションの保持

**Reason**: サーバーファースト（フラグ `NEXT_PUBLIC_LOCAL_FIRST`・tRPC の画面の読み書き・drain）を消すため、その Scenario を外す。MODIFIED では Scenario を外せないので、名前を変えて ADDED の「オフラインで開いたときのセッションの保持」に置き換える。
**Migration**: なし。

### Requirement: セッション切れのときの扱い

**Reason**: サーバーファースト（フラグ `NEXT_PUBLIC_LOCAL_FIRST`・tRPC の画面の読み書き・drain）を消すため、その Scenario を外す。MODIFIED では Scenario を外せないので、名前を変えて ADDED の「セッションが切れたときの扱い」に置き換える。
**Migration**: なし。

## ADDED Requirements

### Requirement: オフラインで開いたときのセッションの保持

システムは、セッションの取得が 401 以外のエラー（通信のエラー・5xx）で失敗し、最後に確かめてから 30 日以内の `lastKnownUser` があれば、そのユーザーとして `status: "offline"` でログイン中の表示を続けなければならない（MUST）。`"offline"` の間は、ログイン中だけの状態を消さず、merge を始めず、セッションの取り直しの途中も `"offline"` を保つ。`online` イベント・前面に戻ったとき・同期が成功したときにセッションを取り直す。

#### Scenario: オフラインで開き直しても lastKnownUser のユーザーとしてログイン中の表示になる
- **WHEN** `lastKnownUser` があり、セッションの取得が通信のエラーで失敗する
- **THEN** `status` は `"offline"`、`user` は `lastKnownUser` のユーザーになり、merge 済みならユーザー DB のデータが見える

#### Scenario: セッションの取得が 5xx でも offline になる
- **WHEN** `lastKnownUser` があり、セッションの取得が 503 で失敗する
- **THEN** `status` は `"offline"` になる

#### Scenario: lastKnownUser がなければ offline にならない
- **WHEN** `lastKnownUser` がなく、セッションの取得が通信のエラーで失敗する
- **THEN** `status` は `"unauthenticated"`、`user` は null で、ログイン中だけの状態は消さない（今のまま）

#### Scenario: 最後に確かめてから 30 日を過ぎた lastKnownUser では offline にならない
- **WHEN** `lastKnownUser` の `verifiedAt` が 30 日より前で、セッションの取得が通信のエラーで失敗する
- **THEN** `status` は `"unauthenticated"`、`user` は null になる

#### Scenario: offline の間は merge を始めない
- **WHEN** `status` が `"offline"` で、そのユーザーの merge 済みの印がない
- **THEN** `sync.merge` を呼ばず、ゲスト DB のデータを消さない

#### Scenario: オンラインに戻るとセッションを取り直してログイン中に戻る
- **WHEN** `status` が `"offline"` の間に `online` イベントが来て、セッションの取得がユーザーを返す
- **THEN** `status` は `"authenticated"` になる

#### Scenario: offline の間の取り直しでは loading にならない
- **WHEN** `status` が `"offline"` の間に、セッションの取り直しが始まる
- **THEN** 取り直しが終わるまで `status` は `"offline"`、`user` は `lastKnownUser` のままで、同期エンジンは作り直されない

#### Scenario: 5xx で offline になったあと同期が成功するとセッションを取り直す
- **WHEN** セッションの取得が 503 で `"offline"` になり、`navigator.onLine` は true のまま、その後の同期が成功する
- **THEN** セッションを取り直し、ユーザーが返れば `status` は `"authenticated"` になる

#### Scenario: offline から authenticated に戻ると merge する
- **WHEN** merge 済みの印がないまま `"offline"` になり、その後 `"authenticated"` に戻る
- **THEN** `sync.merge` が呼ばれる（`"offline"` の間に merge の試みを使い切らない）

### Requirement: セッションが切れたときの扱い

ログイン中の同期が 401 になったとき、システムは、未送信の変更をユーザー DB に残したまま、「ログインの有効期限が切れました」と再ログインのボタンを出さなければならない（MUST）。オンラインでセッションがないと確かめられたとき（セッションの取得が正常に応答してユーザーがない、または 401）、`lastKnownUser` のユーザー DB に未送信・送信できない変更がなければ、ログアウトと同じ端末の後始末（「ログアウトのときの端末の後始末」）をする。変更が残っていれば、ユーザー DB と `lastKnownUser` を残し、ゲストの表示のヘッダーの下に同じ知らせを出す。同じユーザーで再ログインしたら、残っていた変更を送る。セッション切れの知らせとオフラインの知らせが両方当たるときは、セッション切れの知らせだけを出す。ログアウトの途中は、セッションがないことを確かめても、この判定をしない。

#### Scenario: 同期が 401 になると再ログインの知らせを出し変更を残す
- **WHEN** ローカルファーストで未送信の変更が 2 件ある状態で、同期が 401 になる
- **THEN** 「ログインの有効期限が切れました」と再ログインのボタンが出て、ユーザー DB のキューの 2 件は残る

#### Scenario: セッションがなく未送信の変更もなければ後始末をする
- **WHEN** `lastKnownUser` があり、そのユーザー DB のキューが空で、オンラインでセッションの取得がユーザーなしを返す
- **THEN** そのユーザー DB とランタイムキャッシュと `lastKnownUser` が消え、ゲストの表示になる

#### Scenario: セッションがなく未送信の変更があれば残して知らせる
- **WHEN** `lastKnownUser` があり、そのユーザー DB に未送信の変更が 1 件あり、オンラインでセッションの取得がユーザーなしを返す
- **THEN** ユーザー DB と `lastKnownUser` は残り、ゲストの表示の上に「ログインの有効期限が切れました」と再ログインのボタンが出る

#### Scenario: セッション切れとオフラインが両方当たるとセッション切れだけを出す
- **WHEN** 同期が 401 になったあと、オフラインになる
- **THEN** 出る知らせは「ログインの有効期限が切れました」だけ

#### Scenario: ログアウトの途中はセッション切れの判定をしない
- **WHEN** ログアウトで `signOut()` が成功し、セッションの取得がユーザーなしを返す
- **THEN** セッション切れの知らせは出ず、ユーザー DB は一度だけ消され、作り直されない

#### Scenario: 同じユーザーで再ログインすると残っていた変更を送る
- **WHEN** セッション切れで未送信の変更を残したあと、同じユーザーでログインする
- **THEN** 残っていた変更が `sync.push` で送られ、キューが空になる

