---
name: mutation
description: shopping-memos で、追加したテストが本当に不具合を捕まえるかを、コードをわざと壊して確かめる (mutation テスト)。共有の worktree を壊さないよう、専用の一時 worktree だけで行う。テスト担当が仕上げに使う。
---

# mutation

Stryker などの道具は入れず、手で 1 か所ずつ壊します。

## 守ること

- **壊すのは、専用の一時 worktree の中だけです。** 共有の worktree (`.worktrees/<branch>`) やリポジトリのルートでは、絶対に書き換えも `git checkout -- .` もしません。
- **対象は、今回変わった関数だけです** (`git diff origin/develop...<branch> --stat` で見ます)。1 回につき 5〜10 か所までにします。

## 手順

シェルは呼ぶたびに cwd が元に戻ります。**どのコマンドも、一時 worktree を `cd <M> &&` か `git -C <M>` で名指しして** 動かします。名指しを忘れると、壊していないコードでテストが回ったり、`git checkout -- .` が共有の worktree の未コミットの変更を消したりします。

以下、`<W>` は共有の worktree (`.worktrees/<branch>`) の絶対パス、`<M>` は一時 worktree の絶対パス (`<scratch>/mut-<name>`。`<scratch>` はシステムが示すスクラッチパッド) です。

1. 一時 worktree を作り、依存を入れます。
   ブランチは `mut-<branch の / を - にしたもの>` にします (`--detach` にしない)。フック (`scripts/hooks/openspec-guard.sh`) は `mut-*` のブランチでの書き換えを通します。ブランチが無いと「ブランチ (不明)」で止まります。
   ```sh
   git -C <W> worktree add -B mut-<name> <M> <branch>
   cd <M> && npm ci
   ```
2. 1 か所ずつ (Edit で、`<M>` の下のファイルを) 壊して、関係するテストのファイルだけを回します。
   ```sh
   # 例: 条件を反転する、グループのメンバーシップ・所有者の確かめを外す、
   #     sync.push / sync.pull の groupId の絞り込みを外す、エラーを捨てる、境界の値を 1 ずらす、Zod の上限を外す
   cd <M> && { npx vitest run <関係するテストのファイル> >/dev/null 2>&1 && echo SURVIVED || echo killed; }
   git -C <M> checkout -- .   # 一時 worktree の中だけを戻す
   ```
3. テストを通ってしまった壊し方 (SURVIVED) があれば、それを捕まえるテストを足します。テストを足すのは共有の worktree (`<W>`) の方です。
4. 終わったら必ず片付けます。
   ```sh
   git -C <W> worktree remove --force <M> && git -C <W> branch -D mut-<name> && git -C <W> worktree prune
   ```
5. 報告は 1 行にします: `mutation: n 件中 n 件 killed (残ったもの: <場所>)`。
