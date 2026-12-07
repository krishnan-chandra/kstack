#!/usr/bin/env node
/**
 * Analyze local video/audio files or remote video URLs with Google Gemini 4 Hydrogen
 * strictly through OpenRouter (never direct Google Gemini/Vertex endpoints).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** A value at an external boundary that must be narrowed before domain use. */
type BoundaryValue = ReturnType<<T>(value: T) => T>;

type JsonValue = string | number | boolean | null | undefined | JsonObject | JsonValue[];

interface JsonObject {
	[key: string]: JsonValue;
}

export const OPENROUTER_CHAT_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
export const DEFAULT_MODEL = "google/gemini-4-hydrogen";
export const DEFAULT_PROMPT =
	"Analyze this media thoroughly. Describe key visual events, spoken audio or dialogue, on-screen text, and notable timestamps.";
export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_TIMEOUT_SECONDS = 300;

const OPENROUTER_HOST = "openrouter.ai";
const OPENROUTER_PATH = "/api/v1/chat/completions";
const GOOGLE_MODEL_RE = /^google\/[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/;

const VIDEO_MIME_BY_EXT = new Map<string, string>([
	[".mp4", "video/mp4"],
	[".mov", "video/mov"],
	[".webm", "video/webm"],
	[".mpeg", "video/mpeg"],
	[".mpg", "video/mpeg"],
]);

const AUDIO_FORMAT_BY_EXT = new Map<string, string>([
	[".wav", "wav"],
	[".mp3", "mp3"],
	[".m4a", "m4a"],
	[".aac", "aac"],
	[".ogg", "ogg"],
	[".oga", "ogg"],
	[".flac", "flac"],
	[".aiff", "aiff"],
	[".aif", "aiff"],
]);

export type VideoProcessingMode = "agentic" | "static";
export type ReasoningEffort = "low" | "medium" | "high";

export interface ResolvedApiKey {
	key: string;
	source: string;
}

export interface PreparedMediaPart {
	part: VideoContentPart | AudioContentPart;
	summary: EncodedMediaSummary;
}

export interface EncodedMediaSummary {
	kind: "video" | "audio";
	source: "file" | "url";
	input: string;
	format: string;
	bytes?: number;
}

interface TextContentPart {
	type: "text";
	text: string;
}

interface VideoUrlPayload {
	url: string;
	processing?: VideoProcessingMode;
}

interface VideoContentPart {
	type: "video_url";
	video_url: VideoUrlPayload;
}

interface AudioContentPart {
	type: "input_audio";
	input_audio: {
		data: string;
		format: string;
	};
}

type UserContentPart = TextContentPart | VideoContentPart | AudioContentPart;

export interface OpenRouterRequestBody {
	model: string;
	messages: Array<{ role: "system"; content: string } | { role: "user"; content: UserContentPart[] }>;
	max_tokens?: number;
	reasoning?: { effort: ReasoningEffort };
}

export interface UsageSummary {
	promptTokens?: number;
	completionTokens?: number;
	totalTokens?: number;
}

export interface AnalysisResult {
	endpoint: string;
	model: string;
	provider?: string;
	responseId?: string;
	text: string;
	usage?: UsageSummary;
	inputs: EncodedMediaSummary[];
}

export interface ParsedCliArgs {
	inputs: string[];
	prompt?: string;
	promptFile?: string;
	system?: string;
	model: string;
	processing?: VideoProcessingMode;
	reasoning?: ReasoningEffort;
	maxTokens?: number;
	maxBytes: number;
	timeoutSeconds: number;
	json: boolean;
	help: boolean;
}

export interface AnalyzeDependencies {
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	fetchImpl?: typeof fetch;
	endpoint?: string;
	readStdin?: () => string;
}

export interface CliIo extends AnalyzeDependencies {
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
}

export class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}
}

function isString(value: BoundaryValue): value is string {
	return Object.prototype.toString.call(value) === "[object String]";
}

function isNumber(value: BoundaryValue): value is number {
	return Object.prototype.toString.call(value) === "[object Number]" && Number.isFinite(value);
}

function isRecord(value: BoundaryValue): value is JsonObject {
	return Object.prototype.toString.call(value) === "[object Object]";
}

function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return join(homedir(), value.slice(2));
	return value;
}

function getAgentDir(env: NodeJS.ProcessEnv): string {
	const configured = env.PI_CODING_AGENT_DIR?.trim();
	if (!configured) return join(homedir(), ".pi", "agent");
	return expandHome(configured);
}

/**
 * Enforce that every outbound HTTP request targets OpenRouter's chat completions endpoint
 * and never a direct Google Gemini or Vertex AI host.
 */
export function assertOpenRouterEndpoint(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new UsageError(`Invalid OpenRouter endpoint URL: ${url}`);
	}
	if (parsed.protocol !== "https:") {
		throw new UsageError(`OpenRouter endpoint must use https:// (received ${parsed.protocol}).`);
	}
	if (parsed.hostname.toLowerCase() !== OPENROUTER_HOST) {
		throw new UsageError(
			`Refusing to send media to non-OpenRouter host "${parsed.hostname}". Requests must route through ${OPENROUTER_HOST}, never directly to Google APIs.`,
		);
	}
	if (parsed.pathname !== OPENROUTER_PATH) {
		throw new UsageError(`OpenRouter endpoint path must be ${OPENROUTER_PATH} (received ${parsed.pathname}).`);
	}
	return parsed.toString();
}

/**
 * Normalize and validate an OpenRouter Google model ID.
 * Accepts either `google/gemini-4-hydrogen` or `openrouter/google/gemini-4-hydrogen`.
 */
export function normalizeGoogleOpenRouterModel(rawModel?: string): string {
	const trimmed = (rawModel ?? DEFAULT_MODEL).trim();
	if (!trimmed) return DEFAULT_MODEL;
	const stripped = trimmed.startsWith("openrouter/") ? trimmed.slice("openrouter/".length) : trimmed;
	if (!GOOGLE_MODEL_RE.test(stripped)) {
		throw new UsageError(
			`Invalid model "${trimmed}". Expected a Google model routed through OpenRouter such as "${DEFAULT_MODEL}" (or "openrouter/${DEFAULT_MODEL}").`,
		);
	}
	return stripped;
}

/**
 * Resolve an OpenRouter API key from OPENROUTER_API_KEY or Pi's auth.json (openrouter entry only).
 * Direct Google keys (GEMINI_API_KEY, GOOGLE_API_KEY, auth.google, auth["google-vertex"]) are never read.
 */
export function resolveOpenRouterApiKey(env: NodeJS.ProcessEnv = process.env): ResolvedApiKey {
	const envKey = env.OPENROUTER_API_KEY?.trim();
	if (envKey) return { key: envKey, source: "OPENROUTER_API_KEY" };

	const authPath = join(getAgentDir(env), "auth.json");
	if (existsSync(authPath)) {
		let parsed: BoundaryValue;
		try {
			parsed = JSON.parse(readFileSync(authPath, "utf8"));
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new UsageError(`Failed to parse ${authPath} while resolving OpenRouter credentials: ${detail}`);
		}
		if (isRecord(parsed) && isRecord(parsed.openrouter)) {
			const entry = parsed.openrouter;
			if (isString(entry.key) && entry.key.trim().length > 0) {
				return { key: entry.key.trim(), source: authPath };
			}
		}
	}

	throw new UsageError(
		`Missing OpenRouter API key. Set OPENROUTER_API_KEY or configure the "openrouter" entry in ${authPath}. Direct Google API keys are intentionally not used.`,
	);
}

function classifyUrl(raw: string): "https" | "disallowed-scheme" | "file-path" {
	const lower = raw.toLowerCase();
	if (lower.startsWith("https://")) return "https";
	if (lower.startsWith("http://") || lower.startsWith("file://") || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
		return "disallowed-scheme";
	}
	return "file-path";
}

export function prepareMediaPart(
	rawInput: string,
	options: { cwd: string; maxBytes: number; processing?: VideoProcessingMode },
): PreparedMediaPart {
	const input = rawInput.trim();
	if (!input) {
		throw new UsageError("Media input path or URL cannot be empty.");
	}

	const kind = classifyUrl(input);
	if (kind === "disallowed-scheme") {
		if (input.toLowerCase().startsWith("file://")) {
			throw new UsageError(`Pass local media as a filesystem path instead of a file:// URL: ${input}`);
		}
		throw new UsageError(`Remote media URLs must use https:// (received ${input}).`);
	}

	if (kind === "https") {
		let parsed: URL;
		try {
			parsed = new URL(input);
		} catch {
			throw new UsageError(`Invalid media URL: ${input}`);
		}
		const videoPayload: VideoUrlPayload = { url: parsed.toString() };
		if (options.processing !== undefined) videoPayload.processing = options.processing;
		return {
			part: { type: "video_url", video_url: videoPayload },
			summary: {
				kind: "video",
				source: "url",
				input: parsed.toString(),
				format: "url",
			},
		};
	}

	const filePath = resolve(options.cwd, expandHome(input));
	if (!existsSync(filePath)) {
		throw new UsageError(`Media file not found: ${filePath}`);
	}
	const stat = statSync(filePath);
	if (!stat.isFile()) {
		throw new UsageError(`Media input must be a regular file: ${filePath}`);
	}
	if (stat.size === 0) {
		throw new UsageError(`Media file is empty: ${filePath}`);
	}
	if (stat.size > options.maxBytes) {
		const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
		const limitMb = (options.maxBytes / (1024 * 1024)).toFixed(1);
		throw new UsageError(
			`Media file ${filePath} is ${sizeMb} MiB, exceeding the ${limitMb} MiB inline limit. Trim or compress the file, or raise --max-mb if the upstream endpoint accepts larger base64 payloads.`,
		);
	}

	const ext = extname(filePath).toLowerCase();
	const videoMime = VIDEO_MIME_BY_EXT.get(ext);
	if (videoMime !== undefined) {
		const base64 = readFileSync(filePath).toString("base64");
		const videoPayload: VideoUrlPayload = { url: `data:${videoMime};base64,${base64}` };
		if (options.processing !== undefined) videoPayload.processing = options.processing;
		return {
			part: { type: "video_url", video_url: videoPayload },
			summary: {
				kind: "video",
				source: "file",
				input: filePath,
				format: videoMime,
				bytes: stat.size,
			},
		};
	}

	const audioFormat = AUDIO_FORMAT_BY_EXT.get(ext);
	if (audioFormat !== undefined) {
		const base64 = readFileSync(filePath).toString("base64");
		return {
			part: { type: "input_audio", input_audio: { data: base64, format: audioFormat } },
			summary: {
				kind: "audio",
				source: "file",
				input: filePath,
				format: audioFormat,
				bytes: stat.size,
			},
		};
	}

	const supportedVideo = [...VIDEO_MIME_BY_EXT.keys()].join(", ");
	const supportedAudio = [...AUDIO_FORMAT_BY_EXT.keys()].join(", ");
	throw new UsageError(
		`Unsupported media extension "${ext || "(none)"}" for ${filePath}. Supported video: ${supportedVideo}. Supported audio: ${supportedAudio}. Convert or remux the file to a supported format first.`,
	);
}

function parsePositiveInt(raw: string, flag: string): number {
	if (!/^\d+$/.test(raw)) {
		throw new UsageError(`${flag} must be a positive integer (received "${raw}").`);
	}
	const value = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new UsageError(`${flag} must be a positive integer (received "${raw}").`);
	}
	return value;
}

function parsePositiveNumber(raw: string, flag: string): number {
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		throw new UsageError(`${flag} must be a positive number (received "${raw}").`);
	}
	return value;
}

function requireFlagValue(argv: string[], index: number, flag: string): string {
	const value = argv[index + 1];
	if (value === undefined) {
		throw new UsageError(`Missing value for ${flag}.`);
	}
	return value;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
	const inputs: string[] = [];
	let prompt: string | undefined;
	let promptFile: string | undefined;
	let system: string | undefined;
	let model = DEFAULT_MODEL;
	let processing: VideoProcessingMode | undefined;
	let reasoning: ReasoningEffort | undefined;
	let maxTokens: number | undefined;
	let maxBytes = DEFAULT_MAX_BYTES;
	let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
	let json = false;
	let help = false;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			help = true;
			continue;
		}
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--input" || arg === "-i") {
			inputs.push(requireFlagValue(argv, i, arg));
			i++;
			continue;
		}
		if (arg === "--prompt" || arg === "-p") {
			prompt = requireFlagValue(argv, i, arg);
			i++;
			continue;
		}
		if (arg === "--prompt-file") {
			promptFile = requireFlagValue(argv, i, arg);
			i++;
			continue;
		}
		if (arg === "--system") {
			system = requireFlagValue(argv, i, arg);
			i++;
			continue;
		}
		if (arg === "--model" || arg === "-m") {
			model = requireFlagValue(argv, i, arg);
			i++;
			continue;
		}
		if (arg === "--processing") {
			const value = requireFlagValue(argv, i, arg);
			if (value !== "agentic" && value !== "static") {
				throw new UsageError(`--processing must be "agentic" or "static" (received "${value}").`);
			}
			processing = value;
			i++;
			continue;
		}
		if (arg === "--reasoning") {
			const value = requireFlagValue(argv, i, arg);
			if (value !== "low" && value !== "medium" && value !== "high") {
				throw new UsageError(`--reasoning must be "low", "medium", or "high" (received "${value}").`);
			}
			reasoning = value;
			i++;
			continue;
		}
		if (arg === "--max-tokens") {
			maxTokens = parsePositiveInt(requireFlagValue(argv, i, arg), arg);
			i++;
			continue;
		}
		if (arg === "--max-mb") {
			maxBytes = Math.round(parsePositiveNumber(requireFlagValue(argv, i, arg), arg) * 1024 * 1024);
			i++;
			continue;
		}
		if (arg === "--timeout") {
			timeoutSeconds = parsePositiveInt(requireFlagValue(argv, i, arg), arg);
			i++;
			continue;
		}
		if (arg === "--") {
			for (let j = i + 1; j < argv.length; j++) inputs.push(argv[j]);
			break;
		}
		if (arg.startsWith("-")) {
			throw new UsageError(`Unknown option: ${arg}`);
		}
		inputs.push(arg);
	}

	if (!help) {
		if (inputs.length === 0) {
			throw new UsageError("At least one media file path or https:// video URL is required.");
		}
		if (prompt !== undefined && promptFile !== undefined) {
			throw new UsageError("Pass either --prompt or --prompt-file, not both.");
		}
		model = normalizeGoogleOpenRouterModel(model);
	}

	return {
		inputs,
		prompt,
		promptFile,
		system,
		model,
		processing,
		reasoning,
		maxTokens,
		maxBytes,
		timeoutSeconds,
		json,
		help,
	};
}

function resolvePromptText(parsed: ParsedCliArgs, cwd: string, readStdin: () => string): string {
	if (parsed.prompt !== undefined) {
		const trimmed = parsed.prompt.trim();
		if (!trimmed) throw new UsageError("--prompt cannot be empty.");
		return trimmed;
	}
	if (parsed.promptFile !== undefined) {
		const content =
			parsed.promptFile === "-" ? readStdin() : readFileSync(resolve(cwd, expandHome(parsed.promptFile)), "utf8");
		const trimmed = content.trim();
		if (!trimmed) throw new UsageError(`Prompt file ${parsed.promptFile} is empty.`);
		return trimmed;
	}
	return DEFAULT_PROMPT;
}

function extractApiErrorMessage(body: BoundaryValue, status: number, rawText: string): string {
	if (isRecord(body) && isRecord(body.error)) {
		const errObj = body.error;
		const message = isString(errObj.message) ? errObj.message : "Unknown OpenRouter API error";
		const code = isNumber(errObj.code) || isString(errObj.code) ? ` (code ${String(errObj.code)})` : "";
		if (isRecord(errObj.metadata) && isString(errObj.metadata.raw) && errObj.metadata.raw.trim().length > 0) {
			return `OpenRouter error ${status}${code}: ${message} — ${errObj.metadata.raw.trim()}`;
		}
		return `OpenRouter error ${status}${code}: ${message}`;
	}
	const snippet = rawText.trim().slice(0, 400);
	return `OpenRouter request failed with HTTP ${status}${snippet ? `: ${snippet}` : ""}`;
}

function extractMessageText(content: BoundaryValue): string {
	if (isString(content)) return content;
	if (!Array.isArray(content)) return "";
	const segments: string[] = [];
	for (const part of content) {
		if (isString(part)) {
			segments.push(part);
			continue;
		}
		if (isRecord(part) && isString(part.text)) {
			segments.push(part.text);
		}
	}
	return segments.join("\n");
}

function extractUsage(raw: BoundaryValue): UsageSummary | undefined {
	if (!isRecord(raw)) return undefined;
	const usage: UsageSummary = {};
	if (isNumber(raw.prompt_tokens)) usage.promptTokens = raw.prompt_tokens;
	if (isNumber(raw.completion_tokens)) usage.completionTokens = raw.completion_tokens;
	if (isNumber(raw.total_tokens)) usage.totalTokens = raw.total_tokens;
	if (usage.promptTokens === undefined && usage.completionTokens === undefined && usage.totalTokens === undefined) {
		return undefined;
	}
	return usage;
}

export async function analyzeMedia(parsed: ParsedCliArgs, deps: AnalyzeDependencies = {}): Promise<AnalysisResult> {
	const env = deps.env ?? process.env;
	const cwd = deps.cwd ?? process.cwd();
	const fetchImpl = deps.fetchImpl ?? fetch;
	const readStdin = deps.readStdin ?? (() => readFileSync(0, "utf8"));
	const endpoint = assertOpenRouterEndpoint(deps.endpoint ?? OPENROUTER_CHAT_COMPLETIONS_URL);
	const model = normalizeGoogleOpenRouterModel(parsed.model);
	const promptText = resolvePromptText(parsed, cwd, readStdin);

	const mediaParts: Array<VideoContentPart | AudioContentPart> = [];
	const summaries: EncodedMediaSummary[] = [];
	let hasVideo = false;
	for (const rawInput of parsed.inputs) {
		const prepared = prepareMediaPart(rawInput, {
			cwd,
			maxBytes: parsed.maxBytes,
			processing: parsed.processing,
		});
		if (prepared.summary.kind === "video") hasVideo = true;
		mediaParts.push(prepared.part);
		summaries.push(prepared.summary);
	}

	if (parsed.processing !== undefined && !hasVideo) {
		throw new UsageError("--processing applies only to video inputs, but only audio inputs were provided.");
	}

	const { key } = resolveOpenRouterApiKey(env);

	const messages: OpenRouterRequestBody["messages"] = [];
	if (parsed.system !== undefined && parsed.system.trim().length > 0) {
		messages.push({ role: "system", content: parsed.system.trim() });
	}
	const userContent: UserContentPart[] = [{ type: "text", text: promptText }, ...mediaParts];
	messages.push({ role: "user", content: userContent });

	const requestBody: OpenRouterRequestBody = {
		model,
		messages,
	};
	if (parsed.maxTokens !== undefined) requestBody.max_tokens = parsed.maxTokens;
	if (parsed.reasoning !== undefined) requestBody.reasoning = { effort: parsed.reasoning };

	let response: Response;
	try {
		response = await fetchImpl(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${key}`,
				"Content-Type": "application/json",
				"X-Title": "kstack-analyze-video",
				"HTTP-Referer": "https://github.com/kstack/kstack",
			},
			body: JSON.stringify(requestBody),
			signal: AbortSignal.timeout(parsed.timeoutSeconds * 1000),
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`OpenRouter request failed: ${detail}`);
	}

	const rawText = await response.text();
	let parsedBody: BoundaryValue;
	try {
		parsedBody = JSON.parse(rawText);
	} catch {
		parsedBody = undefined;
	}

	if (!response.ok) {
		throw new Error(extractApiErrorMessage(parsedBody, response.status, rawText));
	}
	if (!isRecord(parsedBody)) {
		throw new Error("OpenRouter returned a non-JSON response body.");
	}
	if (isRecord(parsedBody.error)) {
		throw new Error(extractApiErrorMessage(parsedBody, response.status, rawText));
	}

	const choices = parsedBody.choices;
	const firstChoice = Array.isArray(choices) && choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined;
	const message = firstChoice !== undefined && isRecord(firstChoice.message) ? firstChoice.message : undefined;
	const text = message !== undefined ? extractMessageText(message.content).trim() : "";
	const responseId = isString(parsedBody.id) ? parsedBody.id : undefined;
	const responseModel = isString(parsedBody.model) ? parsedBody.model : model;
	const provider = isString(parsedBody.provider) ? parsedBody.provider : undefined;

	if (!text) {
		const finishReason =
			firstChoice !== undefined && isString(firstChoice.finish_reason) ? firstChoice.finish_reason : "unknown";
		throw new Error(
			`OpenRouter returned an empty response (id=${responseId ?? "unknown"}, finish_reason=${finishReason}).`,
		);
	}

	return {
		endpoint,
		model: responseModel,
		provider,
		responseId,
		text,
		usage: extractUsage(parsedBody.usage),
		inputs: summaries,
	};
}

export function formatUsageHelp(): string {
	return [
		"Usage: analyze_media.ts [options] <media-path-or-url> [...]",
		"",
		"Analyze local video/audio files or remote https:// video URLs using Google Gemini 4 Hydrogen",
		"strictly through OpenRouter (https://openrouter.ai/api/v1/chat/completions).",
		"",
		"Options:",
		"  -i, --input <path|url>       Media file path or https:// video URL (repeatable)",
		"  -p, --prompt <text>          Analysis prompt (default: comprehensive visual/audio summary)",
		"      --prompt-file <path|->   Read prompt from file or stdin (-)",
		"      --system <text>          Optional system prompt",
		`  -m, --model <id>             OpenRouter Google model (default: ${DEFAULT_MODEL})`,
		"      --processing <mode>      Gemini video processing mode: agentic | static",
		"      --reasoning <effort>     Reasoning effort: low | medium | high",
		"      --max-tokens <n>         Maximum output tokens",
		`      --max-mb <n>             Max local file size in MiB (default: ${DEFAULT_MAX_BYTES / (1024 * 1024)})`,
		`      --timeout <seconds>      Request timeout in seconds (default: ${DEFAULT_TIMEOUT_SECONDS})`,
		"      --json                   Print structured JSON output to stdout",
		"  -h, --help                   Show this help",
		"",
		"Supported local video: .mp4, .mov, .webm, .mpeg, .mpg",
		"Supported local audio: .wav, .mp3, .m4a, .aac, .ogg, .oga, .flac, .aiff, .aif",
		"Auth: OPENROUTER_API_KEY, falling back to $PI_CODING_AGENT_DIR/auth.json (openrouter entry).",
	].join("\n");
}

export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
	const writeStdout = io.stdout ?? ((text: string) => process.stdout.write(text));
	const writeStderr = io.stderr ?? ((text: string) => process.stderr.write(text));
	let jsonMode = argv.includes("--json");

	try {
		const parsed = parseCliArgs(argv);
		jsonMode = parsed.json;
		if (parsed.help) {
			writeStdout(`${formatUsageHelp()}\n`);
			return 0;
		}
		const result = await analyzeMedia(parsed, io);
		if (parsed.json) {
			writeStdout(`${JSON.stringify(result, null, 2)}\n`);
		} else {
			const providerLabel = result.provider ?? "openrouter";
			const idLabel = result.responseId ?? "unknown";
			writeStderr(`[openrouter] model=${result.model} provider=${providerLabel} id=${idLabel}\n`);
			writeStdout(`${result.text}\n`);
		}
		return 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const exitCode = error instanceof UsageError ? 2 : 1;
		if (jsonMode) {
			writeStderr(`${JSON.stringify({ error: message }, null, 2)}\n`);
		} else {
			writeStderr(`Error: ${message}\n`);
		}
		return exitCode;
	}
}

function isMain(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	return import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
	runCli(process.argv.slice(2)).then((code) => {
		process.exit(code);
	});
}
