# share-in Specification

## Purpose
ほかのアプリの「共有」で受け取った文を、サーバーに渡さずに「まとめて追加」の画面へ渡すための規則を定める。

## ADDED Requirements

### Requirement: 共有の送り先としての登録

manifest は `share_target` を、`action` が `/share`、`method` が `POST`、`enctype` が `application/x-www-form-urlencoded`、`params` が `text` だけの形で持つ SHALL。文が URL に入る `GET` は使ってはならない（MUST NOT）。Service Worker を止めているビルド（`NEXT_PUBLIC_SW_ENABLED=false` か `SW_KILL_SWITCH=true` のどちらか一方でも）の manifest には、`share_target` を入れない SHALL。

#### Scenario: manifest の share_target は POST で文だけを受け取る
- **WHEN** manifest を読む
- **THEN** `share_target` の `action` は `/share`、`method` は `POST`、`enctype` は `application/x-www-form-urlencoded` で、`params` には `text` だけがある

#### Scenario: Service Worker を止めたビルドは共有の送り先にならない
- **WHEN** `NEXT_PUBLIC_SW_ENABLED=false` だけのビルドと、`SW_KILL_SWITCH=true` だけのビルドの manifest を読む
- **THEN** どちらにも `share_target` がない

### Requirement: 共有した文を端末の中で受け取る

Service Worker は、`/share` への画面の移動の POST を自分で受け、サーバーに送らずに、`/lists/paste?from=share` へ 303 で移さなければならない（MUST）。文の読み取りに失敗したときも、POST をサーバーへ流してはならない（MUST NOT）。受け取った文は、先頭の 20,000 文字（UTF-16 の単位）だけを Service Worker のメモリに置き、Cache Storage・IndexedDB・localStorage・URL・コンソールには書いてはならない（MUST NOT）。

#### Scenario: 共有した文はサーバーに送られず画面に並ぶ
- **WHEN** Service Worker が動いている端末で、オフラインのまま「牛乳」「卵」の 2 行の文を `/share` に共有する
- **THEN** 「まとめて追加」の画面に「牛乳」と「卵」が並び、`/share` への通信は出ない

#### Scenario: 共有した文は URL にも端末の保存場所にも残らない
- **WHEN** 文を共有して「まとめて追加」の画面が並べ終わる
- **THEN** URL は `/lists/paste` で文を含まず、Cache Storage・IndexedDB・localStorage・sessionStorage に文がない

#### Scenario: 読み取れない共有もサーバーへ流さない
- **WHEN** 本文を読み取れない POST が `/share` に届く
- **THEN** Service Worker は `/lists/paste?from=share` への 303 を返し、`/share` への通信は出ない

#### Scenario: 長すぎる文は先頭だけを受け取る
- **WHEN** 20,001 文字の文を共有する
- **THEN** 先頭の 20,000 文字だけを受け取り、画面に「文が長いため、途中までを並べています」と出る

### Requirement: 受け取った文を画面に 1 回だけ渡す

Service Worker は、受け取った文を、画面から尋ねられたときに 1 回だけ渡し、渡したらメモリから消す SHALL。受け取ってから 1 分を過ぎた文は渡さない SHALL。次の共有が先に届いたら、前の文は捨てる。画面は、`from=share` で開いたときだけ尋ね、答えを受けるか諦めたら URL から `from` を外す SHALL。答えを待つ間（長くて 3 秒）は読み込み中を出す。文を受け取れなければ（文がない・空、Service Worker がない、答えがない）、「共有された文を受け取れませんでした。もう一度共有するか、ここに貼り付けてください」と出し、貼り付けの欄を使えるようにする SHALL。

#### Scenario: 2 回目に尋ねても渡さない
- **WHEN** 画面が受け取った後に、もう一度尋ねる
- **THEN** 文は渡されない

#### Scenario: 1 分を過ぎた文は渡さない
- **WHEN** 共有を受けてから 1 分を過ぎて、画面が尋ねる
- **THEN** 文は渡されず、メモリからも消える

#### Scenario: 続けて共有すると後の文だけを渡す
- **WHEN** 画面が尋ねる前に、「牛乳」「卵」の順に 2 回共有する
- **THEN** 「卵」だけが渡される

#### Scenario: 一覧から開いた画面は共有の文を取らない
- **WHEN** Service Worker が文を持っている間に、リストの一覧から「まとめて追加」を開く
- **THEN** 貼り付けの欄は空で、Service Worker の文は残っている

#### Scenario: 受け取れなければ貼り付けを案内する
- **WHEN** Service Worker がない端末で `/lists/paste?from=share` を開く
- **THEN** 「共有された文を受け取れませんでした。もう一度共有するか、ここに貼り付けてください」と出て、貼り付けの欄を使える

### Requirement: サーバーに届いた共有は読まずに画面へ移す

Service Worker がなく `POST /share` がサーバーに届いたら、サーバーは、本文を読まず、保存も記録もせず、ログインの状態も見ずに、`/lists/paste?from=share` への 303 を `Cache-Control: no-store` で返さなければならない（MUST）。応答に、届いた内容を含めてはならない（MUST NOT）。プライバシーポリシーに、共有した文がサーバーに届く場合があることと、読まず残さないことを書く SHALL。

#### Scenario: サーバーは本文を読まずに画面へ移す
- **WHEN** 文の入った `POST /share` がサーバーに届く
- **THEN** 本文は読まれず、303 で `/lists/paste?from=share` へ移り、応答に文は含まれない

#### Scenario: プライバシーポリシーに共有の扱いが出る
- **WHEN** プライバシーポリシーを開く
- **THEN** 共有した文はふつう端末の中だけで受け取ること、アプリの準備ができていないとサーバーに届く場合があること、届いた文は読まず保存もしないことが書いてある
