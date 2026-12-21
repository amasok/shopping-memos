## MODIFIED Requirements

### Requirement: 断られたときのクライアント

ログイン中の同期（`SyncEngine`）は、`sync.push` が `TOO_MANY_REQUESTS` で断られたとき、未送信の操作を残したまま、今の「あとで送り直す」（待ちを 2 秒から 5 分まで延ばす）に入る SHALL。ゲストのマージ（`DataMergeContext`）は、`sync.merge` が断られたとき、今の失敗と同じくエラーを出して「もう一度」で送り直せる状態にし、ゲストのデータを消さない SHALL。

#### Scenario: push が回数の上限で断られても未送信の操作は消えず、あとで送り直す
- **WHEN** `sync.push` が `TOO_MANY_REQUESTS`（HTTP 429）で断られる
- **THEN** 同期は送り直しを予約し、キューの操作は残ったまま

#### Scenario: マージが回数の上限で断られてもゲストのデータは残る
- **WHEN** ログインしたあとの `sync.merge` が `TOO_MANY_REQUESTS` で断られる
- **THEN** マージのエラーとして「リクエストが多すぎます。しばらくしてからお試しください」が出て、端末のゲストのデータは消えない
