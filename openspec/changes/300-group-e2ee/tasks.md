# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。DB を通す確かめは `*.db.test.ts`。段階ごとに `feature/300-group-e2ee-<段階>` のブランチと PR で実装する。

## 段階 1: サーバー（リリース A）

PR 1（1.1〜1.3）と PR 2（1.4〜1.7）に分ける。

- [ ] 1.1 #299 の specs（`openspec/changes/299-personal-e2ee/specs/`）の「グループの行の値は平文」の文と Scenario を、「グループの行は group-e2ee の仕様に従う」に直す。`npm run spec:validate` を通す
- [ ] 1.2 `src/modules/e2ee/domain/crypto/` に、公開鍵の組・`g1.` の包み・GK から導く鍵・鎖・証し・招待の秘密を作る。`value.ts`・`src/shared/schemas/e2ee.ts` の `parseE1Envelope` を `g` に広げ、個人の値だけを期待する呼び出し元をすべて直す。jsdom と Node で流す（「サーバーが作った偽の鍵は受け取らない」「すり替えられた公開鍵には鍵を渡さない」の部品の分）
- [ ] 1.3 `schema.ts` に表 3 つと `groups` の列 4 つを足し、migration を作る（expand）
- [ ] 1.4 `groupKeys` ルーターとリポジトリに `registerIdentity`・`getState`・`start`・`pendingRows`・`reencrypt`・`complete`・`rotate` を作る（「全員の準備がそろうまで切り替わらない」「2 台が同時に始めても鍵は 1 つ」「メンバーでない人は包みも公開鍵も読めない」「入れ替えが同時に起きても鍵は 1 つ」）
- [ ] 1.5 `e2eeRules.ts`・`SyncPushService.ts`・`SyncPullService.ts`・`DataMergeService.ts`・`src/shared/schemas/sync.ts` に、版 4・グループの状態・鍵の版の規則を足す（「切り替え済みのグループに平文は書けない」「前の鍵の値は断られる」「古いアプリは更新に進む」「切り替えの完了と平文の送信が重なっても平文は残らない」）
- [ ] 1.6 招待リンクの作成・表示・停止・中身の取得・参加・渡し直しと、`createGroup`・`removeMember` の広げた入力を作る。回数の制限を足す（「リンクの秘密はサーバーに届かない」「作り直すと前のリンクは使えない」「外された人は前のリンクで戻れない」「渡し直すリンクは本人しか使えない」）
- [ ] 1.7 `DrizzleGroupRepository.delete` の行の持ち主、作り直しの実行での公開鍵と包みの削除、保守用の `status` の件数、スイッチを作る（「抜けた人が作った行はオーナーに移る」「スイッチが off なら切り替わらない」）
- [ ] 1.8 リリース A（ユーザーの確認。migration を先に流す）

## 段階 2: 端末（リリース B）

PR 3（2.1〜2.3）、PR 4（2.4〜2.5）、PR 5（2.6〜2.8）に分ける。

- [ ] 2.1 端末の鍵束（`src/modules/e2ee/application/client/groupKeyring.ts`）。包みの写し・偽の鍵の確かめ・DK の期限に合わせた失効・公開鍵の登録（「鍵が閉じるとグループの値も読めなくなる」「サーバーが作った偽の鍵は受け取らない」）
- [ ] 2.2 `rowCipher.ts`・`personalValues.ts`・`recordCipher.ts` を、値の鍵の ID で解き、行のスコープで書く形に広げる。グループの名前を解いて出す（「グループの商品は e1.g の形で送られ、メンバーの画面には名前が出る」）
- [ ] 2.3 `SyncEngine.ts` を版 4 にし、断られた変更の暗号化し直しを足す（「オフラインで積んだ変更は新しい鍵で送り直される」）
- [ ] 2.4 今あるグループの切り替えと、退出の後の鍵の入れ替えを、同期の最後に足す（「途中で閉じても別のメンバーの端末で続く」「抜けた後に書いた値は新しい鍵になる」）
- [ ] 2.5 メンバーを外す・グループを作る・消すを、鍵の処理と合わせる（「グループを消しても作った人は読める」）
- [ ] 2.6 `/invite` と、グループの画面のリンクの共有・貼り付け・作り直し・停止（「未ログインでリンクを開いてもログインの後に参加できる」「平文のグループは今のコードで招待する」）
- [ ] 2.7 準備がまだの人の表示、鍵待ちの表示、渡し直すリンク、作り直しの画面の文、設定画面の「暗号化」の説明とプライバシーの文（「準備がまだの人の名前が出る」）
- [ ] 2.8 E2E 2 本。`rollback.md`・`encryption-keys.md` に、スイッチと戻せる範囲を書く
- [ ] 2.9 リリース B（スイッチは off）→ Preview と実機での確認（LINE からリンクを開くことを含む）→ 本番で on（ユーザーの確認）

## 段階 3: contract（リリース C）

- [ ] 3.1 `status` で、平文のグループが 0 件なのを確かめる
- [ ] 3.2 8 文字のコード・`invite_links`・`invite_code_attempts` を使うコードを消してリリースし、その後の migration で列と表を消す（後方互換のため 2 回に分ける）
- [ ] 3.3 `VACUUM FULL` の手順を渡す。文書（`ARCHITECTURE.md`・`PRD.md`・`docs/operations/`）を直す
- [ ] 3.4 #299 が archive された後に、この change を archive する
