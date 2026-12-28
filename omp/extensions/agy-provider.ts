// Antigravity CLI (`agy`) を omp のモデルプロバイダ `agy` として登録する。
//
// omp はこのプロバイダのモデルへの要求を `agy -p` の子プロセスへ渡す。
// agy は自分のツールでファイルを読み、omp には最終応答の本文だけが返る。
// そのため、エージェント定義の `tools:` は効かない。`--mode plan` はツールの実行を止めず、
// ファイルを編集しないことは依頼文による指示だけが支える。ヘッドレスでは許可の確認を出せず、許可リストにない
// コマンドや読み込みが自動で拒否されて応答なしで終わるため、
// `--dangerously-skip-permissions` で agy のツールの許可をすべて自動承認する。
//
// agy へ渡すのは、エージェント定義の本文、依頼元が task ツールの `context` に書いた共有文脈、
// 依頼元が実行中の計画、および依頼文である。前の3つは、システムプロンプトの Role、Context、Plan の
// 節から取る。omp のツールと作業の進め方を述べた残りの節は、agy には当てはまらないので渡さない。
// 知らない名前の節は、渡すべきかどうかを決められないのでエラーにする。
//
// 渡す文章が `agent://` または `local://` の URL を含むときは、agy がそれを開けないので、
// 先に omp の `read` ツールを呼び出して中身のあるファイルの場所を調べ、URL とファイルの対応を
// 依頼文の後ろへ添える。`read` が返す本文は長い資料では途中で切れるので使わず、
// agy に自分のツールでファイルを読ませる。
//
// 会話の継続には agy の会話 ID を使う。応答の `responseId` に会話 ID を記録し、
// 同じセッションの次の要求では `-r <会話ID>` を付けて、前回の応答より後のやり取りだけを送る。
//
// このプロバイダは `retry.fallbackChains` の切り替え先として、作業の途中から呼ばれることがある。
// そのときは、切り替わる前のモデルが残した応答とツールの結果も、依頼文と同じファイルに並べて渡す。
//
// 利用枠の残りは `agy usage` から読み取り、omp の `/usage` と `omp usage` に `agy` の項目として出す。
//
// agy は定額の利用枠で動き、応答ごとの料金を返さない。omp に出す金額は、agy が報告したトークン数を
// API キー経由（`google`）の同じモデルの単価で換算した値であり、請求額ではない。

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { promisify } from "node:util";
import {
	type AssistantMessage,
	AssistantMessageEventStream,
	type Context,
	type Model,
	type SimpleStreamOptions,
	type UsageLimit,
	type UsageProvider,
} from "@oh-my-pi/pi-ai";
import { calculateCost, getBundledModel } from "@oh-my-pi/pi-catalog";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const PROVIDER = "agy";
const API = "agy-cli";

interface AgyUsage {
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	total_tokens: number;
}

interface AgyStepUpdate {
	step_index: number;
	state: string;
	step_type: string;
	text_delta?: string;
	tool_info?: { name: string; parameters?: unknown };
}

interface AgyResult {
	conversation_id: string;
	status: string;
	response?: string;
	error?: unknown;
	usage?: AgyUsage;
}

/** `agy usage --output-format json` の出力のうち、利用枠の残りを読むのに使う部分。 */
interface AgyQuota {
	status: string;
	error?: unknown;
	command?: {
		data: {
			groups: {
				name: string;
				/** agy は値が 0 の `remaining_fraction` と、未定の `reset_time` を出力しない。 */
				buckets: { id: string; remaining_fraction?: number; reset_time?: string }[];
			}[];
		};
	};
}

/**
 * このプロバイダのモデル（Gemini 4 Carbon と Gemini 4 Hydrogen）が消費する利用枠の、
 * `agy usage` でのバケット ID と、omp に表示する期間。
 * Claude と GPT のモデルの利用枠は、このプロバイダからは消費されないので報告しない。
 */
const QUOTA_WINDOWS: Record<string, { id: string; label: string; durationMs: number }> = {
	"gemini-5h": { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000 },
	"gemini-weekly": { id: "weekly", label: "Weekly", durationMs: 7 * 86_400_000 },
};

type AgyEvent =
	| { event: "init"; conversation_id: string }
	| { event: "step_update"; step_update: AgyStepUpdate }
	| { event: "result"; result: AgyResult };

type Request =
	/** agy を呼ぶ前に、omp の `read` でファイルの場所を調べる URL。 */
	| { kind: "read"; urls: string[] }
	/** agy に読ませる依頼文と、継続する会話 ID（新しい会話なら undefined）。 */
	| { kind: "agy"; conversationId: string | undefined; prompt: string };

/** システムプロンプトを節に分ける見出し。`⁂ Role` のように節の名前が続く。 */
const SECTION_HEADING = /^⁂ (.+)$/gm;
/**
 * システムプロンプトの節の名前と、その節を agy へ渡すときに本文の前へ置く見出し。
 * Role はエージェント定義の本文、Context は依頼元が task ツールの `context` に書いた共有文脈、
 * Plan は依頼元が実行中の計画である。null の節は omp のツールと作業の進め方を述べており、
 * agy には当てはまらないので渡さない。
 */
const SECTION_TITLES: Record<string, string | null> = {
	Role: "",
	Context: "# 共有文脈（依頼元がこの依頼の前提として渡した文章）\n\n",
	Plan: "# 依頼元が実行中の計画\n\n",
	Runtime: null,
	"Tool Policy": null,
	Workflow: null,
	Delivery: null,
	Critical: null,
	Coop: null,
	Completion: null,
};
/** agy が読めない omp の内部 URL。末尾の句読点は URL に含めない。 */
const INTERNAL_URL = /\b(?:agent|local):\/\/[A-Za-z0-9._~\/:#?&=%+-]*[A-Za-z0-9_~\/#=%+-]/g;
/** この拡張が内部 URL のファイルの場所を調べるために出す `read` 呼び出しの ID の接頭辞。 */
const READ_CALL_PREFIX = "agy-read-";

/**
 * 親エージェントが `agent://<id>` へ書き込んだ追加の照会は、omp が返信方法の説明を添えた
 * `<irc>` の枠に包んで届ける。agy は omp の `write` を使えないので、枠を外して本文だけを渡す。
 */
const IRC_ENVELOPE =
	/^<irc>\nIncoming IRC message from agent [^\n]*:\n\n([\s\S]*?)\s*(?:Sent while waiting\/working\.[^\n]*\s*)?(?:If response expected, reply via [^\n]*\s*)?<\/irc>\s*$/;

function plainText(text: string): string {
	if (!text.startsWith("<irc>")) return text;
	const envelope = IRC_ENVELOPE.exec(text);
	if (!envelope) throw new Error("agy provider: unrecognized <irc> message format");
	return envelope[1];
}

function textOf(content: string | { type: string; text?: string }[]): string {
	if (typeof content === "string") return plainText(content);
	return content
		.map(part => {
			if (part.type !== "text" || part.text === undefined) {
				throw new Error(`agy provider: ${part.type} input is not supported`);
			}
			return plainText(part.text);
		})
		.join("\n");
}

/** システムプロンプトのうち agy へ渡す節を、見出しを付けて現れた順に返す。 */
function passedSections(systemPrompt: string[]): string[] {
	const passed: string[] = [];
	for (const block of systemPrompt) {
		const headings = [...block.matchAll(SECTION_HEADING)];
		for (const [i, heading] of headings.entries()) {
			const title = SECTION_TITLES[heading[1]];
			if (title === undefined) throw new Error(`agy provider: unknown system prompt section "${heading[1]}"`);
			if (title === null) continue;
			passed.push(title + block.slice(heading.index + heading[0].length, headings[i + 1]?.index).trim());
		}
	}
	return passed;
}

function buildRequest(context: Context): Request {
	const messages = context.messages;
	let last = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "assistant" && message.provider === PROVIDER && message.responseId) {
			last = i;
			break;
		}
	}
	const conversationId = last >= 0 ? (messages[last] as AssistantMessage).responseId : undefined;

	/** agy へ渡す文章に現れた内部 URL。 */
	const urls = new Set<string>();
	const cite = (text: string): string => {
		for (const url of text.match(INTERNAL_URL) ?? []) urls.add(url);
		return text;
	};

	// 新しい会話では、システムプロンプトのうち agy へ渡す節を先頭に置く。
	// 継続する会話では、agy が前回までのやり取りを覚えているので送り直さない。
	const preface = conversationId === undefined ? passedSections(context.systemPrompt ?? []).map(cite) : [];

	// 前回の agy の応答より後にあるメッセージを、agy に渡す記録として順に並べる。
	// 別のプロバイダから切り替わった直後は、そのモデルの応答とツールの結果もここに入る。
	const parts: string[] = [];
	const calls = new Map<string, string>();
	/** この拡張が出した `read` 呼び出しの ID と、それで場所を調べる URL。 */
	const lookups = new Map<string, string>();
	/** 内部 URL と、その中身があるファイル。 */
	const files = new Map<string, string>();
	let handedOver = false;
	for (const message of messages.slice(last + 1)) {
		// omp は、日付と作業ディレクトリの通知や `@` で添付したファイルの中身などを
		// developer メッセージとして会話に挟む。これも依頼文と同じく agy への入力である。
		if (message.role === "user" || message.role === "developer") {
			parts.push(cite(textOf(message.content)));
		} else if (message.role === "assistant") {
			let said = "";
			for (const part of message.content) {
				if (part.type === "text") {
					said += part.text;
				} else if (part.type === "toolCall") {
					if (part.id.startsWith(READ_CALL_PREFIX)) {
						// この拡張が出した呼び出しなので、引数の path は URL の文字列である。
						lookups.set(part.id, part.arguments.path as string);
					} else {
						calls.set(part.id, `${part.name} ${JSON.stringify(part.arguments)}`);
					}
				}
			}
			if (message.provider !== PROVIDER) handedOver = true;
			if (said.trim()) parts.push(`# ${message.provider}/${message.model} の応答\n\n${said.trim()}`);
		} else {
			const url = lookups.get(message.toolCallId);
			if (url === undefined) {
				const call = calls.get(message.toolCallId) ?? message.toolName;
				parts.push(`# ${call} の結果${message.isError ? "（エラー）" : ""}\n\n${textOf(message.content)}`);
				continue;
			}
			if (message.isError) throw new Error(`agy provider: cannot read ${url}: ${textOf(message.content)}`);
			// 実行中のエージェントを指す `agent://` のように、中身がまだファイルになっていない URL もある。
			const file = (message.details as { resolvedPath?: unknown } | undefined)?.resolvedPath;
			if (typeof file !== "string") {
				throw new Error(`agy provider: ${url} has no file for agy to read: ${textOf(message.content)}`);
			}
			files.set(url, file);
		}
	}
	if (parts.length === 0) throw new Error("agy provider: nothing to send");

	const unread = [...urls].filter(url => !files.has(url));
	if (unread.length > 0) {
		if (!context.tools?.some(tool => tool.name === "read")) {
			throw new Error(
				`agy provider: the request refers to ${unread.join(", ")}, but the agent has no read tool to locate them`,
			);
		}
		return { kind: "read", urls: unread };
	}

	if (handedOver) {
		parts.unshift(
			"以下には、この依頼を途中まで進めた別のモデルの応答と、そのモデルが呼んだツールの結果が含まれる。続きを引き受けて依頼に答えよ。",
		);
	}
	if (files.size > 0) {
		parts.push(
			[
				"# omp の内部 URL が指すファイル",
				"",
				"上の文章にある次の URL は omp の内部 URL であり、そのままでは開けない。中身は矢印の先のファイルにあるので、そのファイルを読むこと。URL の末尾に `:10-20` のような行の範囲が付いているときは、ファイルのその行を指す。",
				"",
				...Array.from(files, ([url, file]) => `- \`${url}\` → \`${file}\``),
			].join("\n"),
		);
	}
	return { kind: "agy", conversationId, prompt: [...preface, ...parts].join("\n\n") };
}

async function run(
	stream: AssistantMessageEventStream,
	model: Model,
	context: Context,
	options: SimpleStreamOptions | undefined,
): Promise<void> {
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const fail = (message: string): void => {
		const aborted = options?.signal?.aborted === true;
		output.stopReason = aborted ? "aborted" : "error";
		output.errorMessage = message;
		stream.push({ type: "error", reason: output.stopReason, error: output });
	};

	let promptDir: string | undefined;
	try {
		if (context.tools?.some(tool => tool.name === "yield")) {
			throw new Error("agy provider: agents with an output schema are not supported");
		}
		const request = buildRequest(context);
		stream.push({ type: "start", partial: output });

		if (request.kind === "read") {
			for (const url of request.urls) {
				const toolCall = {
					type: "toolCall" as const,
					id: `${READ_CALL_PREFIX}${randomUUID()}`,
					name: "read",
					arguments: { path: url },
				};
				const contentIndex = output.content.length;
				output.content.push(toolCall);
				stream.push({ type: "toolcall_start", contentIndex, partial: output });
				stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			}
			output.stopReason = "toolUse";
			stream.push({ type: "done", reason: "toolUse", message: output });
			return;
		}

		promptDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agy-"));
		const promptFile = path.join(promptDir, "request.md");
		await fs.writeFile(promptFile, request.prompt);

		const args = [
			"-p",
			`${promptFile} を全文読み、そこに書かれた依頼に答えよ。ファイルを編集せず、実装計画などのアーティファクトを作らず、答えは最終応答の本文に書くこと。`,
			"--model",
			model.id,
			"--mode",
			"plan",
			"--dangerously-skip-permissions",
			"--output-format",
			"stream-json",
		];
		if (request.conversationId) args.push("-r", request.conversationId);

		const child = spawn("agy", args, {
			cwd: options?.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			signal: options?.signal,
		});
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", chunk => {
			stderr += chunk;
		});
		const exit = Promise.withResolvers<number | null>();
		child.on("error", exit.reject);
		child.on("close", exit.resolve);
		// 中断時は出力を読み終える前に reject されるので、未処理の拒否として扱われないようにする。
		exit.promise.catch(() => {});

		// agy の途中経過（ツール呼び出しと、最終応答より前の発言）を thinking に流す。
		let thinking: { type: "thinking"; thinking: string } | undefined;
		const logActivity = (text: string): void => {
			if (!thinking) {
				thinking = { type: "thinking", thinking: "" };
				output.content.push(thinking);
				stream.push({ type: "thinking_start", contentIndex: 0, partial: output });
			}
			thinking.thinking += text;
			stream.push({ type: "thinking_delta", contentIndex: 0, delta: text, partial: output });
		};
		// 最終応答の本文は result から取るので、発言は次の手順が始まるまで保留する。
		let pendingText = "";
		let pendingStep = -1;
		const flushPending = (): void => {
			if (pendingText.trim()) logActivity(`${pendingText.trimEnd()}\n`);
			pendingText = "";
		};

		let result: AgyResult | undefined;
		for await (const line of readline.createInterface({ input: child.stdout })) {
			if (!line.trim()) continue;
			const event = JSON.parse(line) as AgyEvent;
			if (event.event === "result") {
				result = event.result;
			} else if (event.event === "step_update") {
				const step = event.step_update;
				if (step.step_type === "agent_response" && step.text_delta) {
					if (step.step_index !== pendingStep) flushPending();
					pendingStep = step.step_index;
					pendingText += step.text_delta;
				} else if (step.step_type === "tool" && step.state === "ACTIVE" && step.tool_info) {
					flushPending();
					logActivity(`${step.tool_info.name} ${JSON.stringify(step.tool_info.parameters ?? {})}\n`);
				}
			}
		}
		const code = await exit.promise;

		if (!result) throw new Error(`agy exited with code ${code} without a result: ${stderr.trim()}`);
		if (result.usage) {
			output.usage.input = result.usage.input_tokens;
			output.usage.output = result.usage.output_tokens;
			output.usage.cacheRead = result.usage.cache_read_tokens;
			output.usage.totalTokens = result.usage.total_tokens;
			calculateCost(model, output.usage, output.timestamp);
		}
		if (result.status !== "SUCCESS" || !result.response) {
			throw new Error(`agy returned status ${result.status}: ${JSON.stringify(result.error ?? stderr.trim())}`);
		}
		output.responseId = result.conversation_id;

		if (thinking) {
			stream.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial: output });
		}
		const contentIndex = output.content.length;
		output.content.push({ type: "text", text: result.response });
		stream.push({ type: "text_start", contentIndex, partial: output });
		stream.push({ type: "text_delta", contentIndex, delta: result.response, partial: output });
		stream.push({ type: "text_end", contentIndex, content: result.response, partial: output });
		stream.push({ type: "done", reason: "stop", message: output });
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
	} finally {
		if (promptDir) await fs.rm(promptDir, { recursive: true, force: true });
	}
}

const usage: UsageProvider = {
	id: PROVIDER,
	async fetchUsage(params) {
		const { stdout } = await promisify(execFile)("agy", ["usage", "--output-format", "json"], {
			signal: params.signal,
		});
		const quota = JSON.parse(stdout) as AgyQuota;
		if (quota.status !== "SUCCESS" || !quota.command) {
			throw new Error(`agy usage returned status ${quota.status}: ${JSON.stringify(quota.error)}`);
		}
		const limits: UsageLimit[] = [];
		for (const group of quota.command.data.groups) {
			for (const bucket of group.buckets) {
				const window = QUOTA_WINDOWS[bucket.id];
				if (!window) continue;
				const remainingFraction = bucket.remaining_fraction ?? 0;
				limits.push({
					id: `${PROVIDER}:${bucket.id}`,
					label: group.name,
					scope: { provider: PROVIDER, windowId: window.id },
					window: bucket.reset_time ? { ...window, resetsAt: Date.parse(bucket.reset_time) } : window,
					amount: {
						unit: "percent",
						used: (1 - remainingFraction) * 100,
						limit: 100,
						usedFraction: 1 - remainingFraction,
						remainingFraction,
					},
				});
			}
		}
		if (limits.length !== Object.keys(QUOTA_WINDOWS).length) {
			throw new Error(`agy usage did not report every quota of ${Object.keys(QUOTA_WINDOWS).join(", ")}`);
		}
		return { provider: PROVIDER, fetchedAt: Date.now(), limits };
	},
};

/** `apiModelId` は、API キー経由（`google`）で同じモデルを呼ぶときの ID であり、単価をそこから取る。 */
function agyModel(id: string, name: string, apiModelId: string) {
	const apiModel = getBundledModel("google", apiModelId);
	if (!apiModel) throw new Error(`agy provider: omp has no price for google/${apiModelId}`);
	return {
		id,
		name,
		// 推論の強さは agy のモデル名（末尾の -high など）で決まり、omp からは変えられない。
		reasoning: false,
		input: ["text" as const],
		cost: apiModel.cost,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER, {
		// 必須のメタデータ。通信は streamSimple が担うので、この URL とキーは使われない。
		// キーが空だと omp は利用枠の取得（usage）を呼ばないので、空でない文字列を置く。
		baseUrl: "https://agy-cli.invalid/",
		apiKey: "unused-by-extension",
		api: API,
		usage,
		streamSimple(model, context, options) {
			const stream = new AssistantMessageEventStream();
			void run(stream, model, context, options);
			return stream;
		},
		models: [
			agyModel("gemini-4-carbon-high", "Gemini 4 Carbon (High) via agy", "gemini-4-carbon"),
			agyModel("gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High) via agy", "gemini-4-hydrogen"),
		],
	});
}
