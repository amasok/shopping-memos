# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（data-protection / catalog）。DB を通す確かめは `*.db.test.ts`（`npm run test:db`）。

承認された change を先に develop に取り込み、段階ごとに `feature/297-server-field-encryption-<段階>` のブランチと PR で実装する（feature-design.md の「承認の置き方」）。段階 1〜3 をリリース A、段階 4 をリリース B で出す（design の「DB の変更とリリースの順番」）。archive は段階 4 の PR で行う。

## 段階 1: 暗号の部品・列の型・SQL の比較をアプリへ（DB の変更なし）

- [x] 1.1 `src/infrastructure/crypto/__tests__/keyring.test.ts`・`fieldCipher.test.ts` を先に書き、`keyring.ts`（`FIELD_ENCRYPTION_KEYS`・`FIELD_ENCRYPTION_ACTIVE_KEY` の読み込みと確かめ）と `fieldCipher.ts`（`s1.<版>.<本体>`、AAD はテーブルと列）と `isEnvelope` を作る。鍵の確かめは `src/infrastructure/auth/env.ts`・`startup.ts` の形に合わせ、起動時にも確かめる（data-protection「同じ値を 2 回暗号化すると違う暗号文になる」「別の列の暗号文は復号できない」「1 文字書き換えた暗号文は復号できない」「古い版の鍵の暗号文も読める」「本番と Preview ではテスト用の鍵を断る」）
- [x] 1.2 `src/infrastructure/db/drizzle/__tests__/encryptedText.test.ts` を先に書き、`encryptedText`（`FIELD_ENCRYPTION_WRITE` で書き込みを切り替え、読み出しは移行の間の振る舞い）を作る。AAD はその列の SQL のテーブル名・列名から作る（data-protection「書き込みの暗号化が無効なら平文で保存する」「移行の間は平文と暗号文が混ざっていても読める」「移行の間は s1. で始まる平文の名前もそのまま読める」「鍵の版のない暗号文は移行の間もエラーになり、値を返さない」「書き込みの暗号化が無効でも暗号文の形の入力は暗号化して保存する」）
- [x] 1.3 `src/test/setup.ts` にテスト用の鍵と `FIELD_ENCRYPTION_WRITE=on` を入れ、`scripts/e2e-local.sh`・`scripts/test-db.sh`・`.github/workflows/ci.yml`（main への PR の E2E）・`.github/workflows/sw-e2e.yml` にも CI 用の鍵を入れる。`.env.example` に鍵の作り方を書く
- [x] 1.4 `src/infrastructure/db/__tests__/encryptedColumns.test.ts`（schema から暗号化する列を集め、ソースを読んで比較・並び・生の `sql` に使う所がないことを確かめる。AAD と SQL の名前が合うことも確かめる）を先に書いて RED にする（data-protection「暗号化する列を SQL の比較に使うコードがない」「暗号化する列の AAD は SQL のテーブル名と列名に合う」）
- [x] 1.5 `nameSearch.ts`・`nameOrder.ts` のテストを先に書いて作り、`DrizzleItemRepository.findMany` の検索と `DrizzleTagRepository.findMany` の並びをアプリに移す（catalog「名前の一部で商品を探せる」「% と _ は文字そのものとして探す」「サーバーのタグの一覧も名前の文字コードの順に出す」）
- [x] 1.6 `catalogItemScope.ts` の `findScopedCandidatesByNames`・`deleteScopedItemsByName` と `DataMergeService.findOwnTagIdByName` を、読んでからアプリで比べる形にする（`deleteScopedItemsByName` は `FOR UPDATE` で読む。`findOwnTagIdByName` の Map は作ったタグを足す）。既存のテストを暗号化ありで通す（data-protection「買い物を終えると同じスコープの同じ名前の商品が購入済みになる」「リストと一緒に同じスコープの同じ名前の商品を削除する」「ゲストのデータのマージで同じ名前の個人のタグを使い回す」「ゲストに同じ名前のタグが 2 つあるとサーバーのタグは 1 つになる」「名前で消す間に名前を変えた商品は消さない」）
- [x] 1.7 `schema.ts` の対象の列（メールを除く）を `encryptedText` にする。`*.db.test.ts` で、insert・select・returning・sync.push・sync.pull・グループのメンバーの一覧・パスキーの一覧を通して確かめる（data-protection「商品の名前とメモは暗号文で保存され、読むと元の値が返る」「NULL のメモは NULL のまま保存する」「sync.push の操作の記録は暗号文で保存され、再送には最初の結果を返す」「sync.pull で返す行の名前は平文になる」「グループの名前とメンバーの表示名は暗号文で保存され、メンバーの一覧には平文で出る」「パスキーの名前は暗号文で保存され、設定画面の一覧には平文で出る」）。「鍵の設定がおかしいと書き込みを断る」も db テストで確かめる。1.4 が GREEN になる
- [x] 1.8 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 2: メールアドレス（expand）

- [x] 2.1 Better Auth の adapter に来る呼び出し（メールの OTP の送信とログイン・パスキーの登録とログイン・セッション）を記録する `*.db.test.ts` を書き、`email` を where 以外で使っていないことを確かめる。使っていたら止めてリーダーに相談する
- [x] 2.2 `schema.ts` に `users.emailHash`（NULL 可・一意のインデックス）を足し、`npm run db:generate` で migration を作る（expand だけであることを確かめる）
- [x] 2.3 `emailLookup.ts` のテストを先に書いて作る（`EMAIL_LOOKUP_KEY`、正規化してから HMAC、生の SQL で引く `findUserIdByEmail`）
- [x] 2.4 `encryptingAdapter.ts` のテストを先に書いて作り、`server.ts` の `drizzleAdapter` を包み、`user.additionalFields` に `emailHash` を足す。`users.email` を `encryptedText` にする（data-protection「メールのコードでログインすると、暗号化されたメールのユーザーが見つかる」「大文字の入ったアドレスでも同じユーザーが見つかる」「新しいユーザーを作ると email_hash も書く」「移行の間は email_hash のないユーザーもログインできる」「同じアドレスの HMAC を持つユーザーは 2 人作れない」。どれも書き込みの暗号化を有効にして流す）
- [x] 2.5 `OtpEventRepository.notifyOnce` と `route.e2e.ts`（`like(users.email, …)`・345 行目の `eq(users.email, …)`）のメールでの検索を、`findUserIdByEmail`・ID での検索に替える。CI の E2E のワークフローに `EMAIL_LOOKUP_KEY` を入れる（data-protection「OTP の制限の通知は暗号化されたメールのユーザーにも 1 回だけ届く」）
- [ ] 2.6 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 3: 書き戻しのバッチと保守用の API

- [ ] 3.1 `src/infrastructure/crypto/__tests__/backfill.db.test.ts` を先に書き、`backfill.ts`（encrypt・email-hash・rekey・status）を作る（data-protection「平文の値を暗号化し、残りの件数を返す」「書き戻しでは更新の時刻を変えない」「読んだ後にユーザーが書き換えた値は上書きしない」「古い版の暗号文を有効な版で暗号化し直す」「email_hash のないユーザーに email_hash を書く」「status は件数だけを返す」「s1. で始まる平文も暗号化される」「書き込みの暗号化が無効なら encrypt は断る」「rekey は読んだ後にユーザーが書き換えた値を上書きしない」「email-hash は読んだ後に書き換えられた行を上書きしない」）。生の SQL だけで読み書きし、1 行ごとに自動コミットする
- [ ] 3.2 `src/app/api/maintenance/encryption/__tests__/route.test.ts` を先に書き、保守用の API を作る（data-protection「トークンが違えば 404 を返す」「トークンが設定されていなければ API はない」「形の誤った要求は 400 を返す」「書き戻しが失敗しても応答とログに値を出さない」）。`src/app/api/trpc/[trpc]/route.ts` の `onError` も、`error.cause` の params を出さない形にしてテストを足す
- [ ] 3.3 `scripts/encryption-maintenance.sh`（トークンを標準入力から読んで `-K -` で渡し、残りが 0 になるまで呼ぶ。進まなければ止める。`<base-url>` が https でなければ（localhost を除く）止める。encrypt の前に email_hash が NULL の件数が 0 でなければ止める）とそのテストを作り、`npm run test:scripts` に足す
- [ ] 3.4 `docs/operations/encryption-keys.md`（鍵の置き方（Vercel の Sensitive の環境変数）・本番の手順・Preview とローカルの書き戻し・本番から作った Neon のブランチを別の鍵の環境で使わないこと・鍵の入れ替え・後始末）を書き、`docs/design-doc.md` の「環境とデプロイ」「6. データモデル」を直す
- [ ] 3.5 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 4: 暗号化を必須にする（contract。リリース A の書き戻しが本番で済んでから）

- [ ] 4.1 `encryptedText` のテストを先に直し、平文・知らない方式・復号できない値をエラーにする。`FIELD_ENCRYPTION_WRITE` を消し、いつも暗号化する（data-protection「暗号化が必須になった後は平文の値を読むとエラーにする」）
- [ ] 4.2 `findUserIdByEmail` の、平文の `email` との OR を外す。テストを直す
- [ ] 4.3 `schema.ts` で `users.email` の一意の制約を外し、`users.emailHash` を NOT NULL にして、migration を作る（contract。main への push の migrate で当てる）
- [ ] 4.4 `docs/operations/encryption-keys.md` に、`VACUUM FULL` と Neon のブランチの後始末の手順を足す
- [ ] 4.5 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`
