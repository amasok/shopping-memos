# Gitワークフロー

## コミットメッセージ形式

```
<type>: <description>

[optional body]

Co-Authored-By: <エージェントの名前> <noreply@anthropic.com>
```

- `Co-Authored-By` の行は、Claude Code が付ける既定の形に任せる（`.claude/settings.json` で固定しない）。特定のモデル名を決まりに書かない
- Claude Code のセッション URL（`Claude-Session:` の行など）は、コミット・PR・Issue に載せない（公開リポジトリのため）

### タイプ一覧

| タイプ | 説明 | 例 |
|--------|------|-----|
| `feat` | 新機能 | `feat: 買い物リスト共有機能を追加` |
| `fix` | バグ修正 | `fix: アイテム削除時のエラーを修正` |
| `refactor` | リファクタリング | `refactor: API呼び出しを共通化` |
| `docs` | ドキュメント | `docs: README にセットアップ手順を追加` |
| `test` | テスト | `test: 共有機能のユニットテストを追加` |
| `chore` | 雑務 | `chore: 依存関係を更新` |
| `perf` | パフォーマンス | `perf: リスト取得クエリを最適化` |
| `ci` | CI/CD | `ci: GitHub Actions ワークフローを追加` |

### 良いコミットメッセージ

```
feat: 家族招待機能を追加

- 招待リンクの生成
- メール送信機能
- 招待承認フロー

Fixes #12

Co-Authored-By: <エージェントの名前> <noreply@anthropic.com>
```

### 悪いコミットメッセージ

```
fix: バグ修正
update
WIP
```

## Push前の必須チェック

**リモートにpushする前に、以下のチェックを必ず実行すること。**

```bash
# 1. Lint（必須）
npm run lint

# 2. テスト（必須）
npm run test:run

# 3. ビルド（必須）
npm run build
```

すべてパスしない場合はpushしないこと。CIで失敗するとマージがブロックされる。

## ブランチ戦略

```
main (本番)
  └── develop (開発)
        ├── feature/add-sharing    # 新機能
        ├── fix/item-delete-error  # バグ修正
        └── refactor/api-cleanup   # リファクタリング
```

### ブランチ命名規則

```
feature/<機能名>     # 新機能
fix/<バグ名>         # バグ修正
refactor/<対象>      # リファクタリング
docs/<対象>          # ドキュメント
chore/<対象>         # 依存の更新・開発の道具
```

- `src/` の `.ts`・`.tsx`（テストのファイルを除く）は、承認済みの OpenSpec の change が無いと書き換えられない（`scripts/hooks/openspec-guard.sh`。feature-design.md の「承認の置き方」）。`fix/`・`refactor/`・`chore/` のブランチは change が要らない作業として通る

## プルリクエスト

### PR作成前のチェック

```bash
# 全コミットの差分を確認（最新だけでなく全体）
git diff origin/develop...HEAD

# ビルド確認
npm run build

# テスト実行
npm test

# リント
npm run lint
```

### PRテンプレート

```markdown
## 概要
[変更の概要を1-2文で]

## 変更内容
- 変更点1
- 変更点2

## テスト計画
- [ ] ユニットテスト
- [ ] 統合テスト
- [ ] 手動テスト

## スクリーンショット（UIの場合）
[該当する場合は添付]
```

### PRのルール

- **最新コミットだけでなく全コミットをレビュー**
- 1つのPRは1つの目的
- PRは小さく保つ（500行以下が理想）
- WIPはドラフトPRとして作成

## 機能実装フロー

```
0. 仕様 (OpenSpec の change。feature-design.md)
   - 振る舞いが変わるなら change（proposal・specs）を作り、ユーザーの承認を得る
   - 承認の前にコードを書かない（自明なバグ修正・依存の更新・振る舞いを変えないリファクタは不要）

1. 実装 (shopping-memos-coder エージェント)
   - .worktrees/<branch> で、change があれば tasks.md の順に実装する
   - テストを先に書く（RED → GREEN → REFACTOR。testing.md）。カバレッジ 80% 以上
   - Conventional Commits 形式で、適切な粒度でコミットする

2. テストとレビュー（実装担当が名前を付けないサブエージェントとして呼ぶ）
   - shopping-memos-tester: 壊しにいく側のテスト（境界・失敗・所有者の分離・同期の攻撃）と /mutation
   - shopping-memos-reviewer: 要件と差分（origin/develop...<branch>）だけで見る。high・medium は必ず直す。low は任意

3. archive とコミット
   - change があれば、tester の結果と LGTM がそろった後に archive してコミットする（feature-design.md の「archive の手順」）

4. PR（/land スキル）
   - セキュリティレビューを記録して scripts/pr.sh pr で develop 向けの PR を作る（CLAUDE.md）
```

チームでの受け渡し（tester → reviewer → リーダー）は team-operation.md を参照。

## やってはいけないこと

- ❌ `main` への直接プッシュ
- ❌ `--force` プッシュ（特にmain/develop）
- ❌ 巨大なコミット（1000行以上）
- ❌ 意味のないコミットメッセージ
- ❌ `.env` や認証情報のコミット
- ❌ `--no-verify` でフックをスキップ
