# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。DB を通す確かめは `*.db.test.ts`。段階ごとに `feature/300-group-e2ee-<段階>` のブランチと PR で実装する。

## 段階 1: サーバー（リリース A）

PR 1（1.1〜1.3）と PR 2（1.4〜1.7）に分ける。

- [ ] 1.1 #299 の specs（`openspec/changes/299-personal-e2ee/specs/`）の「グループの行の値は平文」の文と Scenario を、「グループの行は group-e2ee の仕様に従う」に直す。`npm run spec:validate` を通す
- [ ] 1.2 `src/modules/e2ee/domain/crypto/` に、公開鍵の組・`g1.` の包み・GK から導く鍵・鎖・証し・QR の秘密・確認番号を作る。`value.ts`・`src/shared/schemas/e2ee.ts` の `parseE1Envelope` を `g` に広げ、個人の値だけを期待する呼び出し元をすべて直す。jsdom と Node で流す（「サーバーが作った偽の鍵は受け取らない」「すり替えられた公開鍵には鍵を渡さない」の部品の分）
- [ ] 1.3 `schema.ts` に表 5 つと、`groups`・`e2ee_key_sets` の列を足し、migration を作る（expand）
- [ ] 1.4 `groupKeys` ルーターとリポジトリに `registerIdentity`（`authKey` が要る）・`getState`・`listMyWraps`・`start`・`pendingRows`・`reencrypt`・`complete`・`rotate` を作る（「全員の準備がそろうまで切り替わらない」「2 台が同時に始めても鍵は 1 つ」「メンバーでない人は包みも公開鍵も読めない」「入れ替えが同時に起きても鍵は 1 つ」「鍵を持つことを示せない要求は断られる」「入れ替えと作り直しが重なっても、開けない包みは入らない」）
- [ ] 1.5 `e2eeRules.ts`・`SyncPushService.ts`・`SyncPullService.ts`・`DataMergeService.ts`・`src/shared/schemas/sync.ts` に、版 4・グループの状態・鍵の版の規則を足す（「切り替え済みのグループに平文は書けない」「前の鍵の値は断られる」「古いアプリは更新に進む」「切り替えの完了と平文の送信が重なっても平文は残らない」）
- [ ] 1.6 参加と渡し直しの申し込み・承認・断り、QR の作成・取得・参加と、`createGroup`・`updateGroup`・`removeMember`・`joinByInviteCode` の変更、使っていない参加の道の断りを作る。回数の制限を足す（「承認されるまでデータもグループの名前も取れない」「期限の切れた QR では参加できない」「外された人は前のコードや QR で戻れない」「渡し直しは鍵を持つメンバーならだれでも承認できる」「平文のグループは今のコードですぐ参加できる」のサーバーの分）
- [ ] 1.7 `DrizzleGroupRepository.delete` の行の持ち主、作り直しの実行での公開鍵と包みの削除、保守用の `status` の件数、スイッチを作る（「抜けた人が作った行はオーナーに移る」「鍵待ちのオーナーは、鍵を持つ人がいるグループを消せない」「スイッチが off なら切り替わらない」）
- [ ] 1.8 リリース A（ユーザーの確認。migration を先に流す）

## 段階 2: 端末（リリース B）

PR 3（2.1〜2.3）、PR 4（2.4〜2.5）、PR 5（2.6〜2.8）に分ける。

- [ ] 2.1 端末の鍵束（`src/modules/e2ee/application/client/groupKeyring.ts`）。包みの写し・偽の鍵の確かめ・DK の期限に合わせた失効・公開鍵の登録（「鍵が閉じるとグループの値も読めなくなる」「サーバーが作った偽の鍵は受け取らない」）
- [ ] 2.2 `rowCipher.ts`・`personalValues.ts`・`recordCipher.ts` を、値の鍵の ID で解き、行のスコープで書く形に広げる。グループの名前を解いて出す。`resetCopy.ts` に消えたグループの行と GK を入れる（「個人の行に見せかけた値は解かない」「作り直しの写しに、消えたグループの行も入る」「グループの商品は e1.g の形で送られ、メンバーの画面には名前が出る」）
- [ ] 2.3 `SyncEngine.ts` を版 4 にし、design-migration.md の「断られた変更を失わない」を作る。`applyServerRows.ts`・ログアウトの確認の数え方も直す。`USER_DB_VERSION` と `CACHE_VERSION` を上げる（「鍵の入れ替えの間に変えた名前は失われない」「鍵待ちのグループの変更は、個人の同期を止めない」「オフラインで積んだ変更は新しい鍵で送り直される」）
- [ ] 2.4 今あるグループの切り替えと、退出の後の鍵の入れ替えを、同期の最後に足す（「途中で閉じても別のメンバーの端末で続く」「抜けた後に書いた値は新しい鍵になる」）
- [ ] 2.5 メンバーを外す・グループを作る・消すを、鍵の処理と合わせる（「グループを消しても作った人は読める」）
- [ ] 2.6 申し込みの待ちの画面、承認と断りの画面と印、確認番号、QR コードの表示と読み取り、`Permissions-Policy`（「承認すると前の商品も読める」「すり替えられた公開鍵は確認番号で気づける」「QR コードを読むと承認なしで参加できる」「QR の秘密はサーバーに届かない」「カメラを使えないときはコードを案内する」）
- [ ] 2.7 準備がまだの人の表示、鍵待ちの表示、渡し直しの申し込みと承認、作り直しの画面の文、設定画面の「暗号化」の説明とプライバシーの文（「準備がまだの人の名前が出る」）
- [ ] 2.8 E2E 2 本。`rollback.md`・`encryption-keys.md` に、スイッチと戻せる範囲を書く
- [ ] 2.9 リリース B（スイッチは off）→ Preview と実機での確認（Android のアプリのカメラで QR を読むことを含む）→ 本番で on（ユーザーの確認）

## 終わりに

- [ ] 3.1 `status` を確かめ、`VACUUM FULL` の手順を渡す。文書（`ARCHITECTURE.md`・`PRD.md`・`docs/operations/`）を直す
- [ ] 3.2 平文のグループの規則と `invite_links` を消す contract の Issue を作る
- [ ] 3.3 #299 が archive された後に、この change を archive する
