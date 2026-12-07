import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	analyzeMedia,
	assertOpenRouterEndpoint,
	DEFAULT_MODEL,
	normalizeGoogleOpenRouterModel,
	OPENROUTER_CHAT_COMPLETIONS_URL,
	parseCliArgs,
	prepareMediaPart,
	resolveOpenRouterApiKey,
	runCli,
	UsageError,
} from "./analyze_media.ts";

function makeTempDir(prefix = "analyze-video-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("assertOpenRouterEndpoint", () => {
	it("accepts the canonical OpenRouter chat completions URL", () => {
		assert.equal(assertOpenRouterEndpoint(OPENROUTER_CHAT_COMPLETIONS_URL), OPENROUTER_CHAT_COMPLETIONS_URL);
	});

	it("rejects direct Google Gemini and Vertex AI endpoints and non-OpenRouter hosts", () => {
		const forbidden = [
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent",
			"https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/publishers/google/models/gemini-4-hydrogen:generateContent",
			"http://openrouter.ai/api/v1/chat/completions",
			"https://openrouter.ai/api/v1/responses",
			"https://evil.example.com/api/v1/chat/completions",
			"not-a-url",
		];
		for (const url of forbidden) {
			assert.throws(() => assertOpenRouterEndpoint(url), UsageError, `expected rejection for ${url}`);
		}
	});
});

describe("normalizeGoogleOpenRouterModel", () => {
	it("defaults to google/gemini-4-hydrogen and strips an optional openrouter/ prefix", () => {
		assert.equal(normalizeGoogleOpenRouterModel(undefined), DEFAULT_MODEL);
		assert.equal(normalizeGoogleOpenRouterModel("google/gemini-4-hydrogen"), "google/gemini-4-hydrogen");
		assert.equal(normalizeGoogleOpenRouterModel("openrouter/google/gemini-4-hydrogen"), "google/gemini-4-hydrogen");
		assert.equal(
			normalizeGoogleOpenRouterModel("openrouter/google/gemini-4-hydrogen:nitro"),
			"google/gemini-4-hydrogen:nitro",
		);
	});

	it("rejects bare Gemini IDs and non-Google models", () => {
		for (const invalid of [
			"gemini-4-hydrogen",
			"openai/gpt-5",
			"openrouter/anthropic/claude-opus-4",
			"google/bad model",
			"google/a/b",
		]) {
			assert.throws(() => normalizeGoogleOpenRouterModel(invalid), UsageError, `expected rejection for ${invalid}`);
		}
	});
});

describe("resolveOpenRouterApiKey", () => {
	it("prefers OPENROUTER_API_KEY and falls back to Pi auth.json openrouter entry", () => {
		const dir = makeTempDir();
		try {
			writeFileSync(
				join(dir, "auth.json"),
				JSON.stringify({
					openrouter: { type: "api_key", key: "sk-or-from-auth" },
					google: { type: "api_key", key: "google-direct-key" },
				}),
			);

			const fromEnv = resolveOpenRouterApiKey({
				OPENROUTER_API_KEY: "sk-or-from-env",
				PI_CODING_AGENT_DIR: dir,
			});
			assert.equal(fromEnv.key, "sk-or-from-env");
			assert.equal(fromEnv.source, "OPENROUTER_API_KEY");

			const fromAuth = resolveOpenRouterApiKey({ PI_CODING_AGENT_DIR: dir });
			assert.equal(fromAuth.key, "sk-or-from-auth");
			assert.equal(fromAuth.source, join(dir, "auth.json"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never reads GEMINI_API_KEY, GOOGLE_API_KEY, or direct Google entries in auth.json", () => {
		const dir = makeTempDir();
		try {
			writeFileSync(
				join(dir, "auth.json"),
				JSON.stringify({
					google: { type: "api_key", key: "direct-google-key" },
					"google-vertex": { type: "api_key", key: "direct-vertex-key" },
				}),
			);

			assert.throws(
				() =>
					resolveOpenRouterApiKey({
						GEMINI_API_KEY: "direct-gemini-env",
						GOOGLE_API_KEY: "direct-google-env",
						PI_CODING_AGENT_DIR: dir,
					}),
				/Missing OpenRouter API key/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("prepareMediaPart", () => {
	it("encodes local video as base64 data URL and local audio as raw base64 input_audio", () => {
		const dir = makeTempDir();
		try {
			const mp4Path = join(dir, "clip.mp4");
			const wavPath = join(dir, "voice.wav");
			const mp4Bytes = Buffer.from("fake-mp4-bytes");
			const wavBytes = Buffer.from("fake-wav-bytes");
			writeFileSync(mp4Path, mp4Bytes);
			writeFileSync(wavPath, wavBytes);

			const video = prepareMediaPart(mp4Path, { cwd: dir, maxBytes: 1024, processing: "agentic" });
			assert.deepEqual(video.part, {
				type: "video_url",
				video_url: {
					url: `data:video/mp4;base64,${mp4Bytes.toString("base64")}`,
					processing: "agentic",
				},
			});
			assert.equal(video.summary.kind, "video");
			assert.equal(video.summary.format, "video/mp4");
			assert.equal(video.summary.bytes, mp4Bytes.length);

			const audio = prepareMediaPart(wavPath, { cwd: dir, maxBytes: 1024 });
			assert.deepEqual(audio.part, {
				type: "input_audio",
				input_audio: {
					data: wavBytes.toString("base64"),
					format: "wav",
				},
			});
			assert.equal(audio.summary.kind, "audio");
			assert.equal(audio.summary.format, "wav");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("accepts https:// remote video URLs and rejects http://, file://, oversized, and unsupported files", () => {
		const dir = makeTempDir();
		try {
			const remote = prepareMediaPart("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
				cwd: dir,
				maxBytes: 1024,
				processing: "static",
			});
			assert.deepEqual(remote.part, {
				type: "video_url",
				video_url: {
					url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
					processing: "static",
				},
			});
			assert.equal(remote.summary.source, "url");

			assert.throws(() => prepareMediaPart("http://example.com/v.mp4", { cwd: dir, maxBytes: 1024 }), UsageError);
			assert.throws(() => prepareMediaPart("file:///tmp/v.mp4", { cwd: dir, maxBytes: 1024 }), UsageError);

			const mkvPath = join(dir, "unsupported.mkv");
			writeFileSync(mkvPath, Buffer.from("bytes"));
			assert.throws(() => prepareMediaPart(mkvPath, { cwd: dir, maxBytes: 1024 }), /Unsupported media extension/);

			const bigMp4 = join(dir, "big.mp4");
			writeFileSync(bigMp4, Buffer.alloc(2048, 1));
			assert.throws(() => prepareMediaPart(bigMp4, { cwd: dir, maxBytes: 1024 }), /exceeding/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("analyzeMedia and runCli", () => {
	it("sends multimodal payloads strictly to OpenRouter and formats text and JSON output", async () => {
		const dir = makeTempDir();
		try {
			const videoPath = join(dir, "demo.webm");
			const audioPath = join(dir, "track.mp3");
			writeFileSync(videoPath, Buffer.from("webm-data"));
			writeFileSync(audioPath, Buffer.from("mp3-data"));

			const seenRequests: Array<{ url: string; auth: string | null; body: string }> = [];
			const fakeFetch: typeof fetch = async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				const headers = new Headers(init?.headers);
				seenRequests.push({
					url,
					auth: headers.get("Authorization"),
					body: init?.body !== undefined && init.body !== null ? String(init.body) : "",
				});
				return new Response(
					JSON.stringify({
						id: "gen-123",
						model: "google/gemini-4-hydrogen",
						provider: "Google",
						choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Detected two clips." } }],
						usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			};

			const stdoutChunks: string[] = [];
			const stderrChunks: string[] = [];
			const code = await runCli(
				[
					"--input",
					videoPath,
					"--input",
					audioPath,
					"--prompt",
					"Compare the video and audio.",
					"--system",
					"Be concise.",
					"--processing",
					"agentic",
					"--reasoning",
					"medium",
					"--max-tokens",
					"256",
					"--json",
				],
				{
					cwd: dir,
					env: { OPENROUTER_API_KEY: "sk-or-secret" },
					fetchImpl: fakeFetch,
					stdout: (text) => stdoutChunks.push(text),
					stderr: (text) => stderrChunks.push(text),
				},
			);

			assert.equal(code, 0);
			assert.equal(stderrChunks.join(""), "");
			assert.equal(seenRequests.length, 1);
			assert.equal(seenRequests[0].url, OPENROUTER_CHAT_COMPLETIONS_URL);
			assert.equal(seenRequests[0].auth, "Bearer sk-or-secret");

			const sentPayload = JSON.parse(seenRequests[0].body);
			assert.equal(sentPayload.model, "google/gemini-4-hydrogen");
			assert.equal(sentPayload.max_tokens, 256);
			assert.deepEqual(sentPayload.reasoning, { effort: "medium" });
			assert.equal(sentPayload.messages.length, 2);
			assert.deepEqual(sentPayload.messages[0], { role: "system", content: "Be concise." });
			assert.equal(sentPayload.messages[1].content[0].text, "Compare the video and audio.");
			assert.equal(sentPayload.messages[1].content[1].type, "video_url");
			assert.equal(sentPayload.messages[1].content[1].video_url.processing, "agentic");
			assert.equal(sentPayload.messages[1].content[2].type, "input_audio");
			assert.equal(sentPayload.messages[1].content[2].input_audio.format, "mp3");

			const output = JSON.parse(stdoutChunks.join(""));
			assert.equal(output.endpoint, OPENROUTER_CHAT_COMPLETIONS_URL);
			assert.equal(output.provider, "Google");
			assert.equal(output.responseId, "gen-123");
			assert.equal(output.text, "Detected two clips.");
			assert.equal(output.usage.totalTokens, 132);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects --processing when only audio inputs are supplied", async () => {
		const dir = makeTempDir();
		try {
			const audioPath = join(dir, "voice.wav");
			writeFileSync(audioPath, Buffer.from("wav-data"));
			const parsed = parseCliArgs(["--input", audioPath, "--processing", "agentic"]);
			await assert.rejects(
				() => analyzeMedia(parsed, { cwd: dir, env: { OPENROUTER_API_KEY: "sk-or-secret" } }),
				/--processing applies only to video inputs/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("surfaces OpenRouter error envelopes cleanly without leaking the API key", async () => {
		const dir = makeTempDir();
		try {
			const videoPath = join(dir, "demo.mp4");
			writeFileSync(videoPath, Buffer.from("mp4-data"));
			const secret = "sk-or-do-not-leak-999";
			const fakeFetch: typeof fetch = async () =>
				new Response(
					JSON.stringify({
						error: { message: "Provider returned error", code: 400, metadata: { raw: "Video too large" } },
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);

			const stderrChunks: string[] = [];
			const code = await runCli([videoPath, "--prompt", "Summarize"], {
				cwd: dir,
				env: { OPENROUTER_API_KEY: secret },
				fetchImpl: fakeFetch,
				stdout: () => {},
				stderr: (text) => stderrChunks.push(text),
			});

			assert.equal(code, 1);
			const errOut = stderrChunks.join("");
			assert.match(errOut, /Video too large/);
			assert.equal(errOut.includes(secret), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads prompt from --prompt-file stdin (-) and prints text output with stderr metadata", async () => {
		const dir = makeTempDir();
		try {
			const audioPath = join(dir, "note.m4a");
			writeFileSync(audioPath, Buffer.from("m4a-data"));
			const fakeFetch: typeof fetch = async () =>
				new Response(
					JSON.stringify({
						id: "gen-audio-1",
						model: "google/gemini-4-hydrogen",
						provider: "Google AI Studio",
						choices: [
							{
								finish_reason: "stop",
								message: { role: "assistant", content: [{ type: "text", text: "Spoken note." }] },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);

			const stdoutChunks: string[] = [];
			const stderrChunks: string[] = [];
			const code = await runCli([audioPath, "--prompt-file", "-"], {
				cwd: dir,
				env: { OPENROUTER_API_KEY: "sk-or-secret" },
				fetchImpl: fakeFetch,
				readStdin: () => "Transcribe the note.",
				stdout: (text) => stdoutChunks.push(text),
				stderr: (text) => stderrChunks.push(text),
			});

			assert.equal(code, 0);
			assert.equal(stdoutChunks.join(""), "Spoken note.\n");
			assert.match(
				stderrChunks.join(""),
				/\[openrouter\] model=google\/gemini-4-hydrogen provider=Google AI Studio id=gen-audio-1/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
