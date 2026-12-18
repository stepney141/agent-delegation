# Claude Codeでの委任の手引き

本書は、Claude Codeが主エージェントのときに固有の委任手順と落とし穴を記す。
共通規則は[SKILL.md](../SKILL.md)に従う。
codexへ委任するときはClaude Codeのcodexプラグイン（`openai/codex-plugin-cc`）を使い、Gemini 4 Carbon（議論とレビュー）およびGemini 4 Hydrogen（文書の推敲）へ依頼するときは[agy-cli.md](agy-cli.md)に従ってBashツールの`run_in_background`で実行する。

## 役割ごとの呼び出し

`~/.codex/config.toml`の既定モデルに依存しないよう、codexの呼び出しでは毎回`--model`を明示する。`--effort`は利用者の指定があるときだけ渡す。

- 議論の相手（調査と設計書レビュー）：後述の補助スクリプト（`codex-companion.mjs`）の`task`を`--write`なし（読み取り専用）かつ`--model gpt-6.3-astra`で起動し、同時に[agy-cli.md](agy-cli.md)に従って`gemini-4-carbon-high`へ同じ依頼を出す。
- 差分のレビュー：通常のフェーズ差分には補助スクリプトの`review --model gpt-6.3-astra`、方式や前提まで問い直す場面には同じく`adversarial-review --model gpt-6.3-astra`を使い（`/codex:review`と`/codex:adversarial-review`は利用者だけが起動できる）、同時に[agy-cli.md](agy-cli.md)に従って`gemini-4-carbon-high`へ差分ファイルと未追跡ファイル一覧を渡す。
- 初見の読者：Agentツールで`model: "haiku"`を指定した汎用サブエージェントを起動し、1段階目は要約の行範囲だけ、2段階目は全文を読ませる。書き直し後の再確認には、新しいサブエージェントを起動する。
- 実装役：指示書を一時ファイルに書き、補助スクリプトの`task --write --model gpt-6.2-sol --prompt-file <指示書のパス>`で起動する。長い本文を引数に直接埋め込むと権限確認で拒否されることがある。
- 推敲役：[agy-cli.md](agy-cli.md)に従い、`gemini-4-hydrogen-high`を呼び出して推敲を依頼する。

## worktreeへの委任と補助スクリプト

Agentツールの`isolation: "worktree"`や`codex:codex-rescue`サブエージェントは、別ディレクトリのworktreeへの書き込みやバックグラウンド実行の成果回収に適さない。
そのため、worktreeを自分で作り、現在有効になっているcodexプラグインの補助スクリプトを直接呼び出す。
補助スクリプトのパスは、`~/.claude/plugins/installed_plugins.json`内の`codex@openai-codex`にある`installPath`から特定し、`<installPath>/scripts/codex-companion.mjs`を使う（`~/.claude/plugins`全体を検索するとキャッシュ版とmarketplace版が重複して見つかるため避ける）。

```console
node <installPath>/scripts/codex-companion.mjs task --cwd <worktreeのパス> --write --model gpt-6.2-sol --prompt-file <指示書のパス>
```

ジョブの状態は`--cwd`ごとに管理されるため、`status`、`result`、および判断待ちからの再開（`task --resume-last --write --model gpt-6.2-sol --cwd <同じパス> "<回答>"`）はすべて起動時と同じ`--cwd`で実行する。
使い方を確認するときは`node <installPath>/scripts/codex-companion.mjs help`を実行する。サブコマンドの後ろに`--help`を付けると、`--help`を依頼文とする実タスクが起動するので付けてはならない。

## codexサンドボックスの制約

- サンドボックスにはネットワークもGPUもない。依存追加後のロックファイル更新、GPUを要する計算や学習、およびローカルソケット通信を含む複数プロセスの試験を伴う作業では、コード編集だけをcodexに委任し、ロックファイル更新や実行は主エージェントが行う。
- サンドボックスでコミットが防がれる前提にはせず、指示書でステージングとコミットを禁じたうえで、完了後に`git -C <worktreeのパス> log`と`git -C <worktreeのパス> status`を確認する。
- 複数の方式や実装案（変種）を比較する場合は、コミットさせるのではなく対象ごとにパッチファイルを出力させ、`git apply`で検証する。

## 後始末

補助スクリプトは`--cwd`ごとに常駐の`app-server-broker`を起動する。
別worktreeを`--cwd`に指定して補助スクリプトを起動した作業を終えたら、JSONの`"cwd"`にそのworktreeのパスを指定して`SessionEnd`フックを実行し、brokerを止める（補助スクリプトを起動していない`cwd`を指定すると、環境変数経由で親セッション自身のbrokerを止めるおそれがあるため実行しない。`$CODEX_COMPANION_SESSION_ID`はプラグインのセッション開始フックが環境変数に設定している）。

```console
echo "{\"cwd\":\"<worktreeのパス>\",\"session_id\":\"$CODEX_COMPANION_SESSION_ID\",\"hook_event_name\":\"SessionEnd\"}" \
  | CLAUDE_PLUGIN_DATA=~/.claude/plugins/data/codex-openai-codex \
    node <installPath>/scripts/session-lifecycle-hook.mjs SessionEnd
```
