---
name: analyze-video
description: Analyze local video files, local audio files, or YouTube video URLs with Google Gemini 4 Hydrogen through OpenRouter. Use whenever asked to inspect, summarize, transcribe, debug, or answer questions about a video, screen recording, demo clip, YouTube link, or audio recording. Always routes through OpenRouter rather than direct Google APIs, and runs standalone across Kstack or other processes.
license: MIT
compatibility: Requires Node 22.18+ and an OpenRouter API key (`OPENROUTER_API_KEY` or `$PI_CODING_AGENT_DIR/auth.json`).
---

# Analyze video and audio via OpenRouter

Send local video files, local audio files, or YouTube URLs to Google's `google/gemini-4-hydrogen` model strictly through OpenRouter (`https://openrouter.ai/api/v1/chat/completions`) using the bundled standalone CLI.

## Routing invariant

Always call the bundled script:

```bash
node <skill-dir>/scripts/analyze_media.ts [options] <media-path-or-url>
```

The script enforces three boundaries so media requests always hit Google through OpenRouter and never directly through Google:

1. Outbound requests are locked to `https://openrouter.ai/api/v1/chat/completions`; direct Google Gemini or Vertex hosts (`generativelanguage.googleapis.com`, `*.aiplatform.googleapis.com`) are rejected.
2. Credentials resolve strictly from `OPENROUTER_API_KEY`, falling back to the `openrouter` entry in `$PI_CODING_AGENT_DIR/auth.json` (`~/.pi/agent/auth.json`). `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and direct Google entries in `auth.json` are ignored.
3. The default model is `google/gemini-4-hydrogen`. Any `--model` override must name a Google model on OpenRouter (`google/<id>` or `openrouter/google/<id>`).

## Workflow

1. **Check the input format and size.**
   - Supported local video: `.mp4`, `.mov`, `.webm`, `.mpeg`, `.mpg` (base64 data URL via `video_url`).
   - Supported local audio: `.wav`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.oga`, `.flac`, `.aiff`, `.aif` (raw base64 via `input_audio`).
   - Supported remote URLs: `https://` YouTube links (routed by OpenRouter to Google). Non-YouTube remote video URLs and remote audio URLs should be downloaded to a local file first because OpenRouter rejects direct audio URLs and Google endpoints only fetch YouTube URLs.
   - Default inline size guard is `25 MiB` (`--max-mb <n>` adjusts it). If a local video exceeds the limit or uses an unsupported container (such as `.mkv` or `.avi`), trim, downscale (720p is enough for most UI/scene analysis), or remux to `.mp4` / `.wav` before calling the script.

2. **Choose processing mode and prompt.**
   - Write a concrete prompt specifying what to extract: exact timestamps (`MM:SS`), on-screen text or error messages, UI state transitions, spoken quotes, or answers to specific questions.
   - For long videos or targeted moment lookup, pass `--processing agentic` so Gemini navigates the timeline dynamically.
   - For short clips where single-pass frame sampling is enough, omit `--processing` or pass `--processing static`.
   - For hard debugging or detailed reasoning, add `--reasoning medium` or `--reasoning high`.

3. **Run the bundled script.**

   Local video file:

   ```bash
   node <skill-dir>/scripts/analyze_media.ts \
     --input /path/to/recording.mp4 \
     --processing agentic \
     --prompt "List every UI error shown, with MM:SS timestamps and exact error text."
   ```

   Local audio file:

   ```bash
   node <skill-dir>/scripts/analyze_media.ts \
     --input /path/to/recording.wav \
     --prompt "Transcribe the audio with speaker changes and timestamps, then summarize action items."
   ```

   YouTube URL:

   ```bash
   node <skill-dir>/scripts/analyze_media.ts \
     "https://www.youtube.com/watch?v=VIDEO_ID" \
     --processing agentic \
     --prompt "Summarize the architecture walkthrough with timestamps."
   ```

   Multiple inputs or programmatic use from another process:

   ```bash
   OPENROUTER_API_KEY="$OPENROUTER_API_KEY" \
   node <skill-dir>/scripts/analyze_media.ts \
     --input clip-a.mp4 \
     --input clip-b.mp4 \
     --prompt-file prompt.txt \
     --json
   ```

   `--json` prints `{ endpoint, model, provider, responseId, text, usage, inputs }` to stdout. Plain mode prints the analysis to stdout and one `[openrouter] model=... provider=... id=...` metadata line to stderr.

4. **Verify and report.**
   - Confirm the stderr metadata line or JSON `endpoint` / `model` reflects OpenRouter and `google/gemini-4-hydrogen`.
   - Answer the user's question directly, preserving timestamps, verbatim on-screen text, and spoken quotes from the analysis. Keep directly observed evidence distinct from inference or follow-up hypotheses.
   - If the request fails because the clip is too large, truncated, or low-resolution for small text, report the exact failure and narrow or re-encode the segment before retrying.
