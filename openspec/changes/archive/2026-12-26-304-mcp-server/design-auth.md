# Design: 認証の方式（#304）

**勧めるのは、設定で発行する長いトークン（DPoP なし）。** 確かめた資料は最後に並べた。どれも 2026-12-24 に見た。

## MCP の仕様が求める形

今の版は 2026-07-28 [1]。

- 認証そのものは任意。HTTP で認証を付けるなら、この章に従うことが SHOULD
- 従う場合: OAuth 2.1、保護された資源の情報（RFC 9728）の公開が MUST。認可サーバーの情報の公開、PKCE（S256）、`resource` でのあて先の確かめ、公開クライアントの更新トークンの使い捨ても要る [1][2]
- クライアントの登録は、Client ID Metadata Documents が SHOULD。**動的な登録（DCR）は非推奨になり**、古い相手のために残っている [3]
- トークンは `Authorization: Bearer` で毎回送る。URL に入れることは禁止 [1]
- DPoP は、仕様の本体にない。提案（SEP-1932）は未採用のまま開いていて [4]、拡張のリポジトリでは「実験」の置き場にある [5]

長いトークンは、この章の OAuth の形には従わない。ただし、トークンの運び方・401・`Origin` の確かめ・URL に入れないことは仕様に合わせる。

## コネクタの側が対応している形

| 相手 | ヘッダの固定のトークン | OAuth | DPoP |
|---|---|---|---|
| Muse（カスタムコネクタ） | 使えるという第三者の手引きがある [6][7]。**公式の文書では確かめられなかった** | つながったという第三者の報告が 1 つある [8]。別の手引きは、手間がかかる・試していないと書く [6] | 記載を見つけられなかった |
| Muse Code（端末で動く別の製品） | `headers` で指定できる [9] | できる。DCR が既定でオン [9] | 記載なし [9] |
| Claude（カスタムコネクタ。比べるため） | できる [10] | できる（CIMD・DCR） [10] | 記載なし [10] |

- Meta のヘルプ「How Muse works with Connectors」は、本文を取れなかった。検索に出た抜粋では、カスタムコネクタを作れることと、Meta が中身を審査しないことが書かれている [11]
- Muse の安全性の公式記事では、**エージェントは本物のトークンを見ず、代わりの値だけを持ち、通信の出口で本物に差し替わる** [12]

## 比べる

| | 長いトークン | 長いトークン + DPoP | OAuth 2.1 | OAuth 2.1 + DPoP |
|---|---|---|---|---|
| Muse でつながる見込み | あり（段階 1 で確かめる） | ほぼない | あるが、情報が割れている | ほぼない |
| 鍵の預け入れ | 端末だけで包める。発行のときサーバーは鍵を見ない | 同じ | 発行と更新のたびに、サーバーが鍵を開いて包み直す | 同じ |
| 利用者の手間 | 値を 1 回写す | 写す + 鍵の組の登録 | 許可の画面で押すだけ | 押すだけ |
| トークンが漏れたとき | 期限か取り消しまで使われる | 相手の秘密鍵がなければ使えない | 短い期限で切れる。更新トークンが漏れると続く | 秘密鍵がなければ使えない |
| 増える入口 | なし | 署名の確かめと使い回しの記録 | 許可・発行・更新・登録・情報の公開。登録の情報を取りに行くと SSRF の守りも要る | 全部 |
| 作る量 | 小 | 中（独自の形になる） | 大 | 大 |

### 長いトークンを勧める理由

1. **「サーバーだけでは解けない」を一番きれいに保てる**。トークンを端末で作るので、サーバーは要求が来るまでトークンも鍵も見ない。#299 で決めた形のまま
2. 使うのは本人が選んだ 1 つか 2 つのエージェントで、知らないクライアントを受け入れる仕組み（登録・許可の画面）が要らない。だれでも呼べる入口も増えない
3. 弱点は、漏れたら期限まで使われること。期限 90 日・許可の分け方・最後に使った日時・すぐの取り消し・個人のデータだけ、で小さくする

### DPoP を今は入れない理由

- DPoP は、要求ごとにクライアントが秘密鍵で署名し、トークンのハッシュも入れる（RFC 9449 の `ath`）。Muse のエージェントは本物のトークンを持たないので、**正しいハッシュを計算できないと考えられる**（記事 [12] からの推測）。コネクタの基盤が対応しない限り使えない
- 秘密鍵をエージェントの中に置くと、トークンと一緒に漏れやすく、得られるものが小さい
- 止められるのは「トークンだけが漏れた場合」だけ。DB の漏れ・サーバーの乗っ取りには効かない（`design-keys.md` の表）
- 見直すとき: MCP の拡張が正式になり、つなぐ相手が対応したと公式に書いたとき

### Better Auth で足りるか

- 今の版（1.7.25）で使えるもの: ログインの確かめ（`protectedProcedure`）。発行・一覧・取り消しに、そのまま使う
- OAuth にするなら `@better-auth/mcp` があり、許可・PKCE・CIMD・DPoP まで持つ [13]。入れるには `better-auth` を 1.7.32 以上に上げ、表を 7 つほど足す
- ただし、そのままでは**鍵の預け入れに使えない**。このプラグインの `requireMcpAuth` は署名付きのトークン（JWT）だけを受ける [13]。JWT は秘密の乱数ではなく、サーバーの署名の鍵と中身から作られるので、鍵を包む材料にすると「サーバーだけでは解けない」が崩れうる。発行と更新のところで鍵を包み直す差し込み口も、文書では見つからなかった

### あとで OAuth を足すなら（作らない。道が残ることだけを確かめた）

許可の画面で、端末が認可コード（乱数）を作り、コードから導いた鍵でデータの鍵を包む。交換のとき、サーバーがコードで開き、新しいトークンで包み直す。更新のたびに同じことをする。更新の応答が途中で失われると鍵を開けなくなるので、その扱いが要る。`mcp_tokens` の形（ID・証しのハッシュ・包み）は使い回せる。

## 401 の返し方

`WWW-Authenticate: Bearer` だけを返し、`resource_metadata` は付けない。OAuth の情報も公開しない。対応していないのに出すと、相手がサインインを始めて分かりにくく失敗するため。

## 確かめた資料

1. MCP 2026-07-28 Authorization: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
2. 同 Security Considerations: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations
3. 同 Client Registration: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration
4. SEP-1932 DPoP Profile for MCP（open・draft）: https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1932
5. ext-auth の `specification/experimental/dpop.mdx`: https://github.com/modelcontextprotocol/ext-auth
6. 第三者（Parallel）: https://parallel.ai/articles/meta-muse-custom-integrations
7. 第三者（CData。検索の抜粋）: https://www.cdata.com/blog/muse
8. 第三者（Arcade）: https://www.arcade.dev/blog/connect-meta-muse-mcp-gateway/
9. Muse Code 公式: https://dev.meta.ai/docs/muse-code/extending
10. Claude 公式: https://claude.com/docs/connectors/building/authentication
11. Meta のヘルプ（本文は取れず、検索の抜粋だけ）: https://www.meta.com/help/artificial-intelligence/1687253048996149/
12. Muse 公式: https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse
13. Better Auth 公式: https://better-auth.com/docs/plugins/mcp

ほかに使ったもの: Streamable HTTP（`…/2026-07-28/basic/transports/streamable-http`）、道具（`…/2026-07-28/server/tools`）、SDK（https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28）、Muse の公開コネクタの決まり（https://platform.muse.ai/docs）。
