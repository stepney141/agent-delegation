// Antigravity CLI (`agy`) を omp のモデルプロバイダ `agy` として登録する。
//
// omp はこのプロバイダのモデルへの要求を `agy -p` の子プロセスへ渡す。
// agy は自分のツールでファイルを読み、omp には最終応答の本文だけが返る。
// そのため、エージェント定義の `tools:` は効かず、読み取り専用であることは
// `--mode plan` が保証する。ヘッドレスでは許可の確認を出せず、許可リストにない
// コマンドや読み込みが自動で拒否されて応答なしで終わるため、
// `--dangerously-skip-permissions` で agy のツールの許可をすべて自動承認する。
//
// agy へ渡すのは、エージェント定義の本文（システムプロンプトの Role 節）と依頼文である。
// omp のツールの使い方を述べた残りのシステムプロンプトは、agy には当てはまらないので渡さない。
//
// 依頼文が `agent://` または `local://` の URL を含むときは、agy がそれを読めないので、
// 先に omp の `read` ツールを呼び出して中身を取得し、依頼文の後ろへ添える。
//
// 会話の継続には agy の会話 ID を使う。応答の `responseId` に会話 ID を記録し、
// 同じセッションの次の要求では `-r <会話ID>` を付けて、前回の応答より後のやり取りだけを送る。
//
// このプロバイダは `retry.fallbackChains` の切り替え先として、作業の途中から呼ばれることがある。
// そのときは、切り替わる前のモデルが残した応答とツールの結果も、依頼文と同じファイルに並べて渡す。

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
	type AssistantMessage,
	AssistantMessageEventStream,
	type Context,
	type Model,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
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

type AgyEvent =
	| { event: "init"; conversation_id: string }
	| { event: "step_update"; step_update: AgyStepUpdate }
	| { event: "result"; result: AgyResult };

type Request =
	/** agy を呼ぶ前に、omp の `read` で取得する URL。 */
	| { kind: "read"; urls: string[] }
	/** agy に読ませる依頼文と、継続する会話 ID（新しい会話なら undefined）。 */
	| { kind: "agy"; conversationId: string | undefined; prompt: string };

/** サブエージェントのシステムプロンプトのうち、エージェント定義の本文が入る節。 */
const ROLE_SECTION = /⁂ Role\n([\s\S]*?)\n\n⁂ /;
/** agy が読めない omp の内部 URL。末尾の句読点は URL に含めない。 */
const INTERNAL_URL = /\b(?:agent|local):\/\/[A-Za-z0-9._~\/:#?&=%+-]*[A-Za-z0-9_~\/#=%+-]/g;
/** この拡張が内部 URL を取得するために出す `read` 呼び出しの ID の接頭辞。 */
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

	// 前回の agy の応答より後にあるメッセージを、agy に渡す記録として順に並べる。
	// 別のプロバイダから切り替わった直後は、そのモデルの応答とツールの結果もここに入る。
	const parts: string[] = [];
	const urls = new Set<string>();
	const calls = new Map<string, string>();
	const readPaths = new Set<unknown>();
	let handedOver = false;
	for (const message of messages.slice(last + 1)) {
		// omp は、日付と作業ディレクトリの通知や `@` で添付したファイルの中身などを
		// developer メッセージとして会話に挟む。これも依頼文と同じく agy への入力である。
		if (message.role === "user" || message.role === "developer") {
			const text = textOf(message.content);
			parts.push(text);
			for (const url of text.match(INTERNAL_URL) ?? []) urls.add(url);
		} else if (message.role === "assistant") {
			let said = "";
			for (const part of message.content) {
				if (part.type === "text") {
					said += part.text;
				} else if (part.type === "toolCall") {
					calls.set(part.id, `${part.name} ${JSON.stringify(part.arguments)}`);
					if (part.name === "read") readPaths.add(part.arguments.path);
				}
			}
			if (message.provider !== PROVIDER) handedOver = true;
			if (said.trim()) parts.push(`# ${message.provider}/${message.model} の応答\n\n${said.trim()}`);
		} else {
			const body = textOf(message.content);
			const call = calls.get(message.toolCallId) ?? message.toolName;
			if (message.isError && message.toolCallId.startsWith(READ_CALL_PREFIX)) {
				throw new Error(`agy provider: ${call} failed: ${body}`);
			}
			parts.push(`# ${call} の結果${message.isError ? "（エラー）" : ""}\n\n${body}`);
		}
	}
	if (parts.length === 0) throw new Error("agy provider: nothing to send");

	const unread = [...urls].filter(url => !readPaths.has(url) && !readPaths.has(`${url}:raw`));
	if (unread.length > 0) {
		if (!context.tools?.some(tool => tool.name === "read")) {
			throw new Error(
				`agy provider: the request refers to ${unread.join(", ")}, but the agent has no read tool to fetch them`,
			);
		}
		return { kind: "read", urls: unread };
	}

	if (handedOver) {
		parts.unshift(
			"以下には、この依頼を途中まで進めた別のモデルの応答と、そのモデルが呼んだツールの結果が含まれる。続きを引き受けて依頼に答えよ。",
		);
	}
	if (conversationId === undefined) {
		for (const block of context.systemPrompt ?? []) {
			const role = ROLE_SECTION.exec(block);
			if (role) parts.unshift(role[1]);
		}
	}
	return { kind: "agy", conversationId, prompt: parts.join("\n\n") };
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
					arguments: { path: `${url}:raw` },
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

function agyModel(id: string, name: string) {
	return {
		id,
		name,
		// 推論の強さは agy のモデル名（末尾の -high など）で決まり、omp からは変えられない。
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER, {
		// 必須のメタデータ。通信は streamSimple が担うので、この URL とキーは使われない。
		baseUrl: "https://agy-cli.invalid/",
		apiKey: "unused-by-extension",
		api: API,
		streamSimple(model, context, options) {
			const stream = new AssistantMessageEventStream();
			void run(stream, model, context, options);
			return stream;
		},
		models: [
			agyModel("gemini-4-carbon-high", "Gemini 4 Carbon (High) via agy"),
			agyModel("gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High) via agy"),
		],
	});
}
