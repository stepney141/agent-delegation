# Codexでの委任の手引き

本書は、Codexが主エージェントのときに固有の委任手順と落とし穴を記す。
共通規則は[SKILL.md](../SKILL.md)に従う。
Codexが主エージェントのときは実装をCodex自身が行い、他のモデルはそれぞれ次の手段で呼び出す。
Claude Fableの呼び出しにはCodexの`cc`プラグイン（`sendbird/cc-plugin-codex`）を使い、Gemini 4 Carbon（議論とレビュー）およびGemini 4 Hydrogen（文書の推敲）は[agy-cli.md](agy-cli.md)の手順で呼び出す。

## 環境条件

- `cc`プラグイン（内部で`claude`コマンドを起動）と`agy`はいずれも外部APIへ通信するため、ネットワーク制限つきサンドボックスでは昇格実行の承認を要する。
- `$cc:setup`は初回導入時、プラグイン更新後、または接続検査が失敗したときにだけ実行する。
- 環境変数`CLAUDECODE`または`CLAUDE_CODE_ENTRYPOINT`が設定されていると、`cc`プラグインはClaude Code配下からの循環呼び出しと判定して拒否する。ompやClaude Codeのシェルから起動した端末では、`env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT codex`のようにこれらの環境変数を外して`codex`を起動し直す。

## 役割ごとの呼び出し

既定モデルの設定に依存しないよう、`cc`プラグインの呼び出しでは毎回`--model fable`を明示する。

- 議論の相手（調査と設計書レビュー）：`$cc:rescue --fresh --model fable`に「読み取り専用で答え、ファイルを編集しないこと」と明記して依頼し、同時に[agy-cli.md](agy-cli.md)の手順で`gemini-4-carbon-high`へ同じ依頼を出す。`$cc:rescue`に複数行や特殊文字を含む依頼文を渡すときは、一時ファイルに書いて`--prompt-file <絶対パス>`を指定する。`$cc:rescue`の読み取り制限は依頼文に依存するため、実行前後で`git status --porcelain`を比べて作業ツリーが変更されていないことを確かめる。議論の継続には`$cc:rescue --resume --model fable`を使う。
- 差分のレビュー：フェーズごとのコミット前に、通常の差分レビューには`$cc:review --model fable`を、方式、前提、またはトレードオフまで問い直す場面や重点観点を指定する場面には`$cc:adversarial-review --model fable`を使う（主ブランチ全体と比較する場合は、どちらのコマンドにも`--base <主ブランチ>`を添える）。同時に[agy-cli.md](agy-cli.md)の手順で、`git diff`の出力ファイルと未追跡ファイルの一覧を`gemini-4-carbon-high`へ渡してレビューを依頼する。
- 初見の読者：`spawn_agent`で`model: "gpt-6-luna"`、`fork_turns: "none"`、および英小文字、数字、アンダースコア（`_`）からなる`task_name`（例：`plan_reader`）を指定して起動し、`wait_agent`で応答を待つ。`fork_turns`を省くと親の会話履歴が引き継がれて初見の読者にならないため、必ず`"none"`を指定する。文書を書き直した後の再確認では、既存のサブエージェントを使い回さず新規に起動する。
- 推敲役：[agy-cli.md](agy-cli.md)に従い、`gemini-4-hydrogen-high`を呼び出して推敲を依頼する。

## 後始末

`$cc:*`のコマンドを`--background`で起動してClaude Codeジョブが残っている場合は、`$cc:status`で状態と`<job-id>`を確認する。
未読の結果があれば`$cc:result <job-id>`で回収し、不要なジョブは`$cc:cancel <job-id>`で止める。
