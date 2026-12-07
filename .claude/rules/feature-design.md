# 機能設計（OpenSpec）

## 原則

**振る舞いを変える実装の前に、OpenSpec の change（proposal と specs）を作り、ユーザーの承認を得てから実装に入ること。**

- 全体の設計（システムの構成・コンテキスト・目指す構造）は `docs/design-doc.md`
- 今の振る舞いの正は `openspec/specs/`、これから変える分は `openspec/changes/<change>/`
- `docs/features/*.md` は新しく作らない。ほかのもの（passkey-email-auth.md など）は参照用
- 例外: `offline-support.md` は、#62 が終わる（O11）までは #62 の設計の正として更新し続ける。O7〜O9 の change は proposal / design でそこを参照し、振る舞いは change の specs に書く。#62 が終わったら、同期の振る舞いを `openspec/specs/` に移し、offline-support.md は経緯の資料にする

## GitHub Issues と OpenSpec の使い分け

| 置き場所 | 書くこと |
|---------|---------|
| GitHub Issue | 何を・なぜ・優先度・依存・バグ報告・リリースの追跡。タスク管理の正（`task-management.md`） |
| `openspec/changes/<change>/` | Issue に着手するときに作る。振る舞いの仕様の差分（specs）・設計（design）・実装手順（tasks） |
| `openspec/specs/` | 今の振る舞いの正。change の archive で更新される。手で直接書き換えない |

### change が要るもの・要らないもの

- **要る**: 振る舞いが変わる、新機能、仕様があいまいなもの
- **要らない（Issue だけ）**: 自明なバグ修正、依存の更新、振る舞いを変えないリファクタ、docs
- 設計や手順は残したいが仕様の差分がないもの（ツールの導入など）は、change の `.openspec.yaml` に `skip_specs: true` を書き、`openspec archive <change> --skip-specs` で閉じる

## change の作り方

OpenSpec の CLI は devDependency（`@fission-ai/openspec`、2.3 系、Node 22.20 以上。依存の `tar` は脆弱性のため package.json の overrides で 8 系にしている）に入っていて、`npm ci` で入る。`npx openspec ...` か npm の scripts から使う。全部の change と specs の書式の確認は `npm run spec:validate`（`openspec validate --all --strict` と、design.md の大きさの確認 `scripts/check_design_size.sh`。25KB を超えたら design-<段階>.md に分ける）。CI でも動く。
準備（端末ごとに 1 回）: `npx openspec config set telemetry.enabled false`。テレメトリはプロジェクト単位では切れない（2.1 時点。環境変数 `OPENSPEC_TELEMETRY=0` でも切れる）。スキルを更新するときは `openspec update`（`.agents/skills/openspec-*` が書き換わり、`.claude/skills/openspec-*` はそこへのリンク）

```bash
npx openspec new change <Issue番号>-<短い名前>   # 例: 62-o7-catalog-local-first
# または Claude Code で /openspec-propose（proposal・specs・design・tasks をまとめて作る）
npx openspec validate <change> --strict           # 書式の確認（--strict は警告も失敗にする）
npx openspec show <change>
```

- change 名の先頭に Issue 番号を付け、`proposal.md` の冒頭に Issue へのリンクを書く
- `specs/<capability>/spec.md` は差分で書く（`## ADDED Requirements` / `## MODIFIED Requirements` / `## REMOVED Requirements`）。Requirement は `### Requirement:`、Scenario は `#### Scenario:` の下に `- **WHEN**` / `- **THEN**`
- **各 Scenario に対応するテストを 1 つ以上書く**（tester が Scenario ごとに確かめる）
- 既存の機能の spec がまだないときは、その機能に触れる change の中で、触れる範囲の今の振る舞いも書き起こす。一度に全部は書かない
- `tasks.md` は、その change の実装手順のチェックリストとしてだけ使う
- 書き方の細かい規則は `openspec/config.yaml` の `context` と `rules`（OpenSpec のスキルと `openspec instructions` が読み込む）

## フロー

```
1. Issue を確認し、change を作る（proposal・specs、必要なら design、tasks）
2. リーダーがユーザーに proposal と specs のレビューを依頼する
3. ユーザーが承認したら、リーダーが APPROVED を置く（下の「承認の置き方」）
4. 承認後に実装開始（/openspec-apply-change。tasks.md の順に、テストを先に書く）
5. tester が Scenario ごとのテストと E2E を確かめ、reviewer がレビュー（LGTM）
6. tester の結果と LGTM がそろったら、実装の担当が同じブランチで archive してコミットする（下の「archive の手順」）
7. reviewer が archive のコミットを確かめる → 実装の担当がリーダーに報告
   - archive の後に specs の直しが要るとわかったら、archive のコミットを git revert して change に戻し、change の specs（と tasks）を直してから、テスト・レビューを経て archive し直す（振る舞いが変わるならユーザーの承認を取り直す）。specs/ を手で直さない
   - コードだけの直しなら、archive の後のブランチにそのままコミットしてよい
8. リーダーが PR を作り、本文に `Closes #N` と change のパス（archive 後のパス）を書く
```

### 承認の置き方

ユーザーの承認は、change のフォルダの空のファイル `APPROVED` で表す。`scripts/hooks/openspec-guard.sh`（`.claude/settings.json` の Edit・Write・MultiEdit の PreToolUse フック）が、承認の前に `src/` の `.ts`・`.tsx` を書き換えるのを止める。

- ユーザーが proposal と specs を確かめて承認したら、**リーダーが** `touch openspec/changes/<change>/APPROVED` で置き、change と同じブランチでコミットする。実装担当は自分で置かない（フックも Edit・Write で APPROVED を置くのを止める）
- フックが通すのは次のどれか
  - そのブランチが develop との分かれ目から `openspec/changes/**/APPROVED` を足している（未コミット・コミット済み・archive の後のどれでもよい。develop を取り込んで入ったほかの change の APPROVED は数えない）
  - 仕様を先に develop に取り込み、段階ごとのブランチで実装するとき: ブランチ名が `<change>` か `<change>-…`（前に `feature/` などの `<種類>/` が付いてもよい。例: `feature/62-o9-sync-1`）で、develop の `openspec/changes/<change>/APPROVED` がある
  - change が要らない作業のブランチ: `fix/`・`fix-`（自明なバグ修正）、`refactor/`・`refactor-`（振る舞いを変えないリファクタ）、`chore/`・`chore-`（依存の更新）
  - `mut-` のブランチ（`/mutation` スキルの一時 worktree）、マージの途中（ぶつかったところの解決）
- テストのファイル（`*.test.ts`・`*.test.tsx`）、`src/` の外（`e2e/`・`scripts/`・設定ファイル）、`.ts`・`.tsx` 以外は、承認の前でも書ける（テストを先に書くため）
- ブランチ名で通る作業でも、振る舞いが変わるなら change を作って承認を取る（フックはうっかりを防ぐもので、ブランチ名の付け方まではわからない）。シェルのコマンドで書き換えてフックをすり抜けない
- `APPROVED` は archive で change と一緒に `openspec/changes/archive/` に移る

### archive の手順

```bash
git merge develop    # 先に develop を取り込む
C=<change>
# 未完了のタスクがあれば止める（0 件のときも止める）
openspec list --json | jq -e --arg c "$C" '.changes[] | select(.name == $c) | .totalTasks > 0 and .completedTasks == .totalTasks' \
  && openspec archive "$C" -y
# → openspec/changes/archive/YYYY-MM-DD-<change>/ に移り、差分が openspec/specs/ に取り込まれる
```

- 未完了のタスクがあれば archive しない（tasks.md を直すか、残りを Issue にしてから流す）
- `git merge develop` でコードが変わったら、`npm run test:run` を流し直す（tester が確かめた HEAD からずれるため。E2E に関わる変更なら tester に再確認を頼む）
- `-y` を付けない `openspec archive` は、端末で答えられないと spec を更新する確認で止まって失敗する（2.1.0 で確かめた）。エージェントは端末で答えられないので、上のように未完了がないことを確かめてから `-y` で流す
- 仕様の差分がない change（`skip_specs: true`）は `openspec archive "$C" -y --skip-specs`
- 同じ capability を別の change が先に変えていないか、`openspec/specs/` の差分で確かめる（MODIFIED は Requirement ごと置き換えるので、git で衝突しなくても先の変更を消すことがある）

## やってはいけないこと

- ❌ 振る舞いを変えるのに change なしで実装を始める
- ❌ proposal・specs の承認前にコードを書く
- ❌ specs と異なる実装をする（変えるときは change の specs を先に直し、承認を取り直す）
- ❌ archive しないまま PR をマージする
- ❌ archive を tasks.md のタスクにする（必ず未完了が残り、未完了の確認が働かなくなる）
