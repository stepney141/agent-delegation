# agent-delegation

`agent-delegation`は、文書と実装の作業を複数のエージェントで分担するときの役割の割り当てと手順を定めるエージェントスキル（[Agent Skills](https://agentskills.io)形式）である。
利用者と対話する主エージェントが計画、設計の確定、検証、およびコミットを担い、調査と議論、設計書のレビュー、実装、および文書の推敲を別のエージェントやモデルへ任せる。
omp、Claude Code、Codex、およびAntigravity（`agy`）の4つの実行環境に対応する。

## 文書一覧

共通規則は[SKILL.md](SKILL.md)に、実行環境ごとの手順は`references/`に、omp用のエージェント定義は`omp/`に置く。

| 文書 | 定める内容 |
|---|---|
| [SKILL.md](SKILL.md) | 4つの役割（議論の相手、初見の読者、実装役、推敲役）の割り当て、2つの議論の相手との反証の手順、文書の推敲、委任の指示に含める項目、および完了後の確認 |
| [references/delegation-omp.md](references/delegation-omp.md) | ompのサブエージェントへ委任するときの手順 |
| [references/delegation-claude-code.md](references/delegation-claude-code.md) | Claude Codeからcodexとagyへ委任するときの手順 |
| [references/delegation-codex.md](references/delegation-codex.md) | CodexからClaude Codeとagyへ委任するときの手順 |
| [references/delegation-agy.md](references/delegation-agy.md) | agyからcodex、Claude Code、およびサブエージェントへ委任するときの手順 |
| [references/agy-cli.md](references/agy-cli.md) | Claude CodeとCodexからagyのCLIを呼び出す手順 |
| [omp/AGENTS.md](omp/AGENTS.md) | ompの主エージェントが依頼の種類ごとに選ぶ委任先の表 |
| [omp/agents/](omp/agents/) | ompのサブエージェント8つの定義 |
| [omp/extensions/agy-provider.ts](omp/extensions/agy-provider.ts) | `agy`のCLIをompのモデルプロバイダとして登録する拡張 |
| [omp/config.example.yml](omp/config.example.yml) | ompの`config.yml`のうち、このスキルが前提にする部分の設定例 |

## エージェントスキルとしての導入

`~/.agents/skills/`を参照するツール（omp、Codexなど）向けのグローバルスキルとして導入すると、すべてのリポジトリから参照できる。
Claude Codeやagyでも使う場合は、それぞれのグローバルスキルディレクトリへシンボリックリンクを作成する。

```console
git clone https://github.com/stepney141/agent-delegation.git ~/.agents/skills/agent-delegation

# Claude Code でも使う場合（~/.claude/skills がなければ事前に作成する）
ln -s ../../.agents/skills/agent-delegation ~/.claude/skills/agent-delegation

# Antigravity (agy) でも使う場合（~/.gemini/config/skills がなければ事前に作成する）
ln -s ../../../.agents/skills/agent-delegation ~/.gemini/config/skills/agent-delegation
```

## ompへのエージェント定義の導入

ompでは、`SKILL.md`の役割表と`references/delegation-omp.md`が名指しする8つのサブエージェント（`lead`、`researcher`、`fable-analyst`、`astra-analyst`、`carbon-analyst`、`implementer`、`plan-reader`、`proofreader`）の定義が必要である。
この8つの定義、委任先の表、および`agy`プロバイダの拡張を、ompの設定ディレクトリ（`~/.omp/agent/`）へシンボリックリンクで配置する。
`~/.omp/agent/AGENTS.md`を既に使っている場合は、`~/.omp/agent/AGENTS.md`へのリンク（下記の3行目）は作らず、既存のファイルに`@~/.agents/skills/agent-delegation/omp/AGENTS.md`という1行を書き足す。
ompはこの行を`omp/AGENTS.md`の内容に展開して読み込むので、表を複写せずに済む。

```console
mkdir -p ~/.omp/agent/agents ~/.omp/agent/extensions
ln -s ~/.agents/skills/agent-delegation/omp/agents/*.md ~/.omp/agent/agents/
ln -s ~/.agents/skills/agent-delegation/omp/AGENTS.md ~/.omp/agent/AGENTS.md
ln -s ~/.agents/skills/agent-delegation/omp/extensions/agy-provider.ts ~/.omp/agent/extensions/
```

`agy-provider.ts`は、Antigravityのコマンドラインツール`agy`をompのモデルプロバイダ`agy`として登録し、`agy/gemini-4-carbon-high`と`agy/gemini-4-hydrogen-high`の2つのモデルを使えるようにする。
この2つは、Geminiのモデルを割り当てる`carbon-analyst`と`proofreader`が、Google AI Ultraの利用上限に達したときの切り替え先として使う。
後述の`retry`で切り替え先として設定する場合は、`agy`を導入し、`agy login`でサインインしておく必要がある。
ompは起動時に拡張を読み込むため、配置した後に新しく始めたセッションから有効になる。

サブエージェントの各定義（`omp/agents/*.md`）は、使うモデルをモデル名ではなくロール名（`model: "@lead"`など）で指定する。
ロールに割り当てるモデルは、利用者が`~/.omp/agent/config.yml`の`modelRoles`で決める。
設定の例は[omp/config.example.yml](omp/config.example.yml)にあり、次の3つの項目を含む。

- `modelRoles`：8つのロール（`lead`、`research`、`analyze_fable`、`analyze_astra`、`analyze_carbon`、`implement`、`plan_review`、`proofread`）にモデルを割り当てる。モデルのIDは作者の環境のものなので、契約しているプロバイダに合わせて書き換える。
- `task.maxRecursionDepth`：`lead`が`researcher`と分析者（`fable-analyst`、`astra-analyst`、`carbon-analyst`のうち2つ）を起動するために`2`にする。既定値の`1`では、サブエージェントがさらにサブエージェントを起動できない。
- `retry`：定額の利用枠が利用上限に達したとき、同じモデルを別の経路で呼び直すための項目であり、設定するかどうかは任意である。設定例では、Google AI Ultraの利用枠（`google-ai-ultra`）で使うGemini 4 CarbonとGemini 4 Hydrogenは、まず`agy`経由で、それも利用上限に達していればAPIキー経由（`google`）で呼び直す。Codexの利用枠（`openai-codex`）で使うGPTのモデルは、APIキー経由（`openai`）で呼び直す。APIキー経由の呼び出しは、定額の利用枠ではなく従量制で課金される。

`omp/config.example.yml`はompから読まれないので、必要なキーを自分の`~/.omp/agent/config.yml`へ書き写す。

3つの分析者のロールには、定義の名前に合わせて、`analyze_fable`にClaude、`analyze_astra`にGPT、`analyze_carbon`にGeminiの系統のモデルを割り当てる。
主エージェントは自分と系統の異なる2つの分析者を選ぶので、複数の分析者に同じ系統を割り当てると、異なる系統の見解を突き合わせるという目的を果たせない。
