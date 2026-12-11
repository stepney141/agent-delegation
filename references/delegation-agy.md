# agyでの委任の手引き

本書は、agyが主エージェントのときに固有の委任手順と落とし穴を記す。
共通規則は[SKILL.md](../SKILL.md)に従う。
codexへの委任では`run_command`から`codex exec`を実行し、初見の読者と推敲役には`invoke_subagent`で起動する`research`サブエージェント（読み取り専用で親の会話履歴を引き継がない）を使う。

## 役割ごとの呼び出し

`~/.codex/config.toml`の既定値に依存しないよう`-m`と`-s`は毎回明示する。利用者がeffortを指定したときだけ`-c model_reasoning_effort=<値>`を添える。

- 議論の相手（調査と設計書レビュー）：指示書を一時ファイルに書き、必ず`-s read-only`と`-m gpt-6.2-astra`を明示して標準入力から渡す。
  ```console
  codex exec -C <作業ディレクトリ> -s read-only -m gpt-6.2-astra -o <結果のパス> - < <指示書のパス>
  ```
- 差分のレビュー：通常の差分には`review`サブコマンド（未コミットは`--uncommitted`、主ブランチ比較は`--base <主ブランチ>`）を使う。`-C`と`-s`は`review`より前に置く。`review`サブコマンドは`--uncommitted`や`--base`のような対象指定フラグと独自プロンプトを併用できないため、観点を細かく指定するレビューでは上の「議論の相手」と同じく`review`なしの`codex exec -s read-only`を使う。
  ```console
  codex exec -C <worktreeのパス> -s read-only -m gpt-6.2-astra -o <結果のパス> review --uncommitted
  ```
- 初見の読者：`invoke_subagent`で`TypeName: "research"`、`Model: "flash"`を指定し、1段階目は要約の行範囲だけ、2段階目は全文を指定して読ませる。書き直し後の再確認は同じサブエージェントへ`send_message`で送らず、新規に`invoke_subagent`で起動する。
- 推敲役：`invoke_subagent`で`TypeName: "research"`（`Model`は利用者指定がなければ省略）を新規に起動し、対象ファイルパス（一部改訂なら行範囲）を渡して`read_file`で読ませ、行番号つきの指摘を返させる。
- 実装役：指示書を一時ファイルに置き、対象worktreeを`-C`で指定して`-s workspace-write -m gpt-6.2-sol`で実行する。
  ```console
  codex exec -C <worktreeのパス> -s workspace-write -m gpt-6.2-sol -o <結果のパス> - < <指示書のパス>
  ```

同じcodexセッションで議論や判断への回答を続けるときは、`codex exec -C <同じパス> -s <同じモード> -m <同じモデル> resume <セッションID> "<回答>"`を使う（`-C`と`-s`は`resume`より前に置く。並行する実行がなくセッションを混同するおそれがない場合のみ`--last`でもよい）。

## 非同期実行とサンドボックスの制約

- 長時間の`codex exec`は`run_command`の`WaitMsBeforeAsync`を短く設定してバックグラウンドにし、`NotificationTimeoutSeconds`で完了通知を待つ（`sleep`ポーリングはしない）。API通信やリポジトリ外worktreeへのアクセスがagyのサンドボックスに遮断された場合は、その`codex exec`単体を`BypassSandbox: true`で再実行し、前後の別コマンドを連結しない。
- codexの`-s workspace-write`サンドボックスにはネットワークもGPUもない。依存追加後のロックファイル更新、GPU計算、およびローカルソケット通信試験は主エージェントが実行する。
- `-s workspace-write`で実装を委任した完了後は、`git -C <worktreeのパス> log`と`git -C <worktreeのパス> status`で、未許可のコミットがなく変更が範囲内にあることを確かめる。

## 後始末

`codex exec`は完了時に終了するため常駐プロセスの停止は要らない。実行中のバックグラウンドタスクを中止するときは`manage_task`（`list`→`kill`）、不要なサブエージェントを終了するときは`manage_subagents`（`list`→`kill`）を使う。
