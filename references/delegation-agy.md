# agyでの委任の手引き

本書は、agyが主エージェントのときに固有の委任手順と落とし穴を記す。
共通規則は[SKILL.md](../SKILL.md)に従う。
codexへの委任では`run_command`ツールから`codex exec`を、Claude Codeへの委任では`run_command`ツールから`claude -p`を実行する。
初見の読者と推敲役には`invoke_subagent`ツールで起動する`research`サブエージェント（読み取り専用で親の会話履歴を引き継がない）を使う。

## 役割ごとの呼び出し

`~/.codex/config.toml`や`~/.claude/settings.json`の既定値に依存しないよう、モデルと実行モード（サンドボックスや権限モード）は毎回明示する。
利用者がeffortを指定したときだけ、codexには`-c model_reasoning_effort=<値>`を、Claude Codeには`--effort <値>`を添える。
`--bare`を付けるとOAuth認証が使えなくなるため、Claude Codeには`--bare`を付けない。

- 議論の相手（調査と設計書レビュー）：指示書を一時ファイルに書き、codex（`gpt-6.3-astra`）とClaude Code（`fable`）の2つへ同じ指示書を渡して並列に実行する。codexは`-s read-only`と`-m gpt-6.3-astra`を、Claude Codeは`--model fable`、`--permission-mode plan`、`--tools Read,Glob,Grep`、および`--output-format json`を毎回明示する。`claude -p`は作業ディレクトリを指定する`-C`を持たないため、対象ディレクトリが現在の作業ディレクトリと同じならそのまま実行し、別worktreeのときだけ`cd <worktreeのパス> &&`を前に置く。
  ```console
  codex exec -C <作業ディレクトリ> -s read-only -m gpt-6.3-astra -o <結果のパス> - < <指示書のパス>
  ```
  ```console
  claude -p --model fable --permission-mode plan --tools Read,Glob,Grep --output-format json < <指示書のパス> > <結果のJSONパス>
  ```
  Claude Codeの結果は`jq -r '.subtype, .is_error, .session_id' <結果のJSONパス>`で確かめる。`is_error`が`false`かつ`subtype`が`success`であれば成功とみなし、`jq -r '.result' <結果のJSONパス>`で回答本文を読む。それ以外のときはエラーの内容を利用者へ伝える。
- 差分のレビュー：codexとClaude Codeの2つへ並列に依頼する。
  - codex：観点を独自に指定しない通常の差分レビューには`review`サブコマンド（未コミットは`--uncommitted`、主ブランチ比較は`--base <主ブランチ>`）を使う。`-C`と`-s`は`review`より前に置く。`review`サブコマンドは`--uncommitted`や`--base`のような対象指定フラグと独自プロンプトを併用できないため、観点を細かく指定するレビューでは上の「議論の相手」と同じく`review`なしの`codex exec -s read-only`を使う。
    ```console
    codex exec -C <worktreeのパス> -s read-only -m gpt-6.3-astra -o <結果のパス> review --uncommitted
    ```
  - Claude Code：`--tools Read,Glob,Grep`では`git`コマンドを実行できないため、主エージェントが先に`git -C <worktreeのパス> diff HEAD`（主ブランチ比較なら主ブランチとのmerge-baseからの差分）を一時ファイルへ書き出す。その一時ファイルの絶対パス、`git -C <worktreeのパス> status --short`で確認した未追跡ファイルのパス一覧、および対象worktreeの絶対パスを指示書に書き、上の「議論の相手」と同じ`claude -p`コマンドを対象worktreeで実行する。
- 初見の読者：`invoke_subagent`で`TypeName: "research"`、`Model: "flash"`を指定し、1段階目は要約の行範囲だけ、2段階目は全文を指定して読ませる。書き直し後の再確認は同じサブエージェントへ`send_message`で送らず、新規に`invoke_subagent`で起動する。
- 推敲役：`invoke_subagent`で`TypeName: "research"`（`Model`は利用者指定がなければ省略）を新規に起動し、対象ファイルパス（一部改訂なら行範囲）を渡して`read_file`で読ませ、行番号つきの指摘を返させる。
- 実装役：指示書を一時ファイルに置き、対象worktreeを`-C`で指定して`-s workspace-write -m gpt-6.2-sol`で実行する。
  ```console
  codex exec -C <worktreeのパス> -s workspace-write -m gpt-6.2-sol -o <結果のパス> - < <指示書のパス>
  ```

同じセッションで反証の照会や委任先からの判断待ちへの回答を続けるときは、それぞれ初回と同じ作業ディレクトリで次のコマンドを使う。

- codex：`-C`と`-s`は`resume`より前に置く。並行する実行がなくセッションを混同するおそれがない場合のみ、`<セッションID>`の代わりに`--last`を使ってもよい。
  ```console
  codex exec -C <同じパス> -s <同じモード> -m <同じモデル> resume <セッションID> "<回答>"
  ```
- Claude Code：初回の出力JSONにある`session_id`を`--resume`に指定し、追加の指示書を標準入力から渡す（別worktreeなら`cd <同じworktreeのパス> &&`を前に置く）。
  ```console
  claude -p --resume <session_id> --model fable --permission-mode plan --tools Read,Glob,Grep --output-format json < <追加指示書のパス> > <結果のJSONパス>
  ```

## 非同期実行とサンドボックスの制約

- 実行に時間がかかる`codex exec`や`claude -p`は`run_command`の`WaitMsBeforeAsync`を短く設定してバックグラウンドにし、`NotificationTimeoutSeconds`で完了通知を待つ（`sleep`によるポーリングはしない）。議論の相手2つへ同時に依頼するときは、2つの`run_command`を同じターンで並列に起動する。
- API通信、実行ファイルの参照、またはリポジトリ外のworktreeへのアクセスがagyのサンドボックスに遮断された場合は、その`codex exec`または`claude -p`単体を`BypassSandbox: true`で再実行する。指示書の作成、`git diff`の書き出し、および`jq`による結果抽出は同じコマンドにまとめず、サンドボックス内の別コマンドに分ける。
- codexの`-s workspace-write`サンドボックスにはネットワークもGPUもない。依存追加後のロックファイル更新、GPU計算、およびローカルソケット通信試験は主エージェントが実行する。
- `-s workspace-write`で実装を委任した完了後は、`git -C <worktreeのパス> log`と`git -C <worktreeのパス> status`で、未許可のコミットがなく変更が範囲内にあることを確かめる。

## 後始末

`codex exec`と`claude -p`はいずれも完了時に終了するため常駐プロセスの停止は要らない。実行中のバックグラウンドタスクを中止するときは`manage_task`（`list`→`kill`）、不要なサブエージェントを終了するときは`manage_subagents`（`list`→`kill`）を使う。
