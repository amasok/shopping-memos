# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（data-protection / catalog）。DB を通す確かめは `*.db.test.ts`（`npm run test:db`）。

承認された change を先に develop に取り込み、段階ごとに `feature/297-server-field-encryption-<段階>` のブランチと PR で実装する（feature-design.md の「承認の置き方」）。段階 1〜3 をリリース A、段階 4 をリリース B で出す（design の「DB の変更とリリースの順番」）。archive は段階 4 の PR で行う。

## 段階 1: 暗号の部品・列の型・SQL の比較をアプリへ（DB の変更なし）

- [ ] 1.1 `src/infrastructure/crypto/__tests__/keyring.test.ts`・`fieldCipher.test.ts` を先に書き、`keyring.ts`（`FIELD_ENCRYPTION_KEYS`・`FIELD_ENCRYPTION_ACTIVE_KEY` の読み込みと確かめ）と `fieldCipher.ts`（`s1.<版>.<本体>`、AAD はテーブルと列）を作る（data-protection「同じ値を 2 回暗号化すると違う暗号文になる」「別の列の暗号文は復号できない」「1 文字書き換えた暗号文は復号できない」「古い版の鍵の暗号文も読める」「鍵の設定がおかしいと書き込みを断る」）
- [ ] 1.2 `src/infrastructure/db/drizzle/__tests__/encryptedText.test.ts` を先に書き、`encryptedText`（`FIELD_ENCRYPTION_WRITE` で書き込みを切り替え、読み出しは移行の間の振る舞い）を作る（data-protection「書き込みの暗号化が無効なら平文で保存する」「移行の間は平文と暗号文が混ざっていても読める」「移行の間は s1. で始まる平文の名前もそのまま読める」）
- [ ] 1.3 `src/test/setup.ts` にテスト用の鍵と `FIELD_ENCRYPTION_WRITE=on` を入れ、`scripts/e2e-local.sh`・`scripts/test-db.sh` にも入れる。`.env.example` に鍵の作り方を書く
- [ ] 1.4 `src/infrastructure/db/__tests__/encryptedColumns.test.ts`（ソースを読んで、暗号化する列を比較・並びに渡す所がないことを確かめる）を先に書いて RED にする（data-protection「暗号化する列を SQL の比較に使うコードがない」）
- [ ] 1.5 `nameSearch.ts`・`nameOrder.ts` のテストを先に書いて作り、`DrizzleItemRepository.findMany` の検索と `DrizzleTagRepository.findMany` の並びをアプリに移す（catalog「名前の一部で商品を探せる」「% と _ は文字そのものとして探す」「サーバーのタグの一覧も名前の文字コードの順に出す」）
- [ ] 1.6 `catalogItemScope.ts` の `findScopedCandidatesByNames`・`deleteScopedItemsByName` と `DataMergeService.findOwnTagIdByName` を、読んでからアプリで比べる形にする。既存のテストを暗号化ありで通す（data-protection「買い物を終えると同じスコープの同じ名前の商品が購入済みになる」「リストと一緒に同じスコープの同じ名前の商品を削除する」「ゲストのデータのマージで同じ名前の個人のタグを使い回す」）
- [ ] 1.7 `schema.ts` の対象の列（メールを除く）を `encryptedText` にする。`*.db.test.ts` で、insert・select・returning・sync.push・sync.pull・グループのメンバーの一覧・パスキーの一覧を通して確かめる（data-protection「商品の名前とメモは暗号文で保存され、読むと元の値が返る」「NULL のメモは NULL のまま保存する」「sync.push の操作の記録は暗号文で保存され、再送には最初の結果を返す」「sync.pull で返す行の名前は平文になる」「グループの名前とメンバーの表示名は暗号文で保存され、メンバーの一覧には平文で出る」「パスキーの名前は暗号文で保存され、設定画面の一覧には平文で出る」）。1.4 が GREEN になる
- [ ] 1.8 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 2: メールアドレス（expand）

- [ ] 2.1 Better Auth の adapter に来る呼び出し（メールの OTP の送信とログイン・パスキーの登録とログイン・セッション）を記録する `*.db.test.ts` を書き、`email` を where 以外で使っていないことを確かめる。使っていたら止めてリーダーに相談する
- [ ] 2.2 `schema.ts` に `users.emailHash`（NULL 可・一意のインデックス）を足し、`npm run db:generate` で migration を作る（expand だけであることを確かめる）
- [ ] 2.3 `emailLookup.ts` のテストを先に書いて作る（`EMAIL_LOOKUP_KEY`、正規化してから HMAC）
- [ ] 2.4 `encryptingAdapter.ts` のテストを先に書いて作り、`server.ts` の `drizzleAdapter` を包み、`user.additionalFields` に `emailHash` を足す。`users.email` を `encryptedText` にする（data-protection「メールのコードでログインすると、暗号化されたメールのユーザーが見つかる」「大文字の入ったアドレスでも同じユーザーが見つかる」「新しいユーザーを作ると email_hash も書く」「移行の間は email_hash のないユーザーもログインできる」「同じアドレスの HMAC を持つユーザーは 2 人作れない」）
- [ ] 2.5 `OtpEventRepository` と `server.ts` の `userEmail`・`route.e2e.ts` のメールでの検索を、`email_hash`・ID での検索に替える
- [ ] 2.6 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 3: 書き戻しのバッチと保守用の API

- [ ] 3.1 `src/infrastructure/crypto/__tests__/backfill.db.test.ts` を先に書き、`backfill.ts`（encrypt・email-hash・rekey・status）を作る（data-protection「平文の値を暗号化し、残りの件数を返す」「書き戻しでは更新の時刻を変えない」「読んだ後にユーザーが書き換えた値は上書きしない」「古い版の暗号文を有効な版で暗号化し直す」「email_hash のないユーザーに email_hash を書く」「status は件数だけを返す」）
- [ ] 3.2 `src/app/api/maintenance/encryption/__tests__/route.test.ts` を先に書き、保守用の API を作る（data-protection「トークンが違えば 404 を返す」「トークンが設定されていなければ API はない」）
- [ ] 3.3 `scripts/encryption-maintenance.sh`（トークンを標準入力から読み、残りが 0 になるまで呼ぶ）とそのテストを作り、`npm run test:scripts` に足す
- [ ] 3.4 `docs/operations/encryption-keys.md`（鍵の置き方・本番の手順・鍵の入れ替え・後始末）を書き、`docs/design-doc.md` の「環境とデプロイ」「6. データモデル」を直す
- [ ] 3.5 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 4: 暗号化を必須にする（contract。リリース A の書き戻しが本番で済んでから）

- [ ] 4.1 `encryptedText` のテストを先に直し、平文・知らない方式・復号できない値をエラーにする。`FIELD_ENCRYPTION_WRITE` を消し、いつも暗号化する（data-protection「暗号化が必須になった後は平文の値を読むとエラーにする」）
- [ ] 4.2 `encryptingAdapter` の、平文の `email` との OR を外す。テストを直す
- [ ] 4.3 `schema.ts` で `users.email` の一意の制約を外し、`users.emailHash` を NOT NULL にして、migration を作る（contract。main への push の migrate で当てる）
- [ ] 4.4 `docs/operations/encryption-keys.md` に、`VACUUM FULL` と Neon のブランチの後始末の手順を足す
- [ ] 4.5 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`
