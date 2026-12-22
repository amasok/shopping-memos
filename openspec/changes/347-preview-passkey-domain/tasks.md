# Tasks

## 1. コードと文書

- [ ] 1.1 `src/infrastructure/auth/__tests__/` の env のテストに、変えた Scenario のテストを書く（「vercel.app の Preview でパスキーを有効にすると起動で止まる」「固定のドメインの Preview ではパスキーを有効にできる」「固定のドメインの Preview でも RP ID が合わないと起動で止まる」）
- [ ] 1.2 `resolvePasskey` を直す（design の D1）
- [ ] 1.3 `docs/INFRASTRUCTURE.md` の環境変数の表と、Preview のパスキーの説明・確認項目を直す
- [ ] 1.4 `infra/domain.tf` に `list-dev.kounoco.net` を足し、`terraform fmt -check`・`terraform validate` を通す
- [ ] 1.5 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run build`

ドメインの適用・DNS・環境変数・実機の確認（design の D4 の 2〜4）は、マージの後に Issue #347 で追う。
