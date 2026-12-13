import { rm, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { readFileBufferRetry } from "../atomic-file.js";
import { isInsideRoots } from "../core/runtime/path-boundary.js";
import type { CanvasGraph, CanvasMediaRef, CanvasNode } from "../protocol.js";
import { sttService } from "../stt-service.js";
import { ttsService } from "../tts-service.js";
import {
	CANVAS_AUDIO_FORMATS,
	describeCanvasMedia,
	writeCanvasAudioMedia,
	type CanvasAudioFormat,
} from "./canvas-media.js";
import { formatCanvasRunInput } from "./canvas-run-input.js";

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MIME_BY_EXT: Record<string, string> = {
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".ogg": "audio/ogg",
	".opus": "audio/ogg",
	".flac": "audio/flac",
	".webm": "audio/webm",
	".mp4": "audio/mp4",
};

export interface CanvasSpeechResult {
	text: string;
	media: CanvasMediaRef;
	engine: string;
	model?: string;
}

export async function executeCanvasSpeechNode(options: {
	dataDir: string;
	graph: CanvasGraph;
	node: CanvasNode;
	cwd: string;
	contractContext: string;
	signal: AbortSignal;
	isCurrent: () => boolean;
}): Promise<CanvasSpeechResult> {
	const { dataDir, graph, node, cwd, contractContext, signal, isCurrent } = options;
	const cfg = node.config ?? {};
	const mode = String(cfg.mode);
	const provider = String(cfg.provider || (mode === "stt" ? "voice-input-local" : "builtin"));
	const model = cfg.model ? String(cfg.model) : undefined;
	if (mode === "tts") {
		const text = (
			contractContext.trim() ||
			graph.run?.input?.text?.trim() ||
			formatCanvasRunInput(graph.run?.input)
		).trim();
		if (!text) throw new Error("TTS node has no text input");
		const audio = await ttsService.synthesize({
			text,
			engine: provider,
			model,
			voice: cfg.voice ? String(cfg.voice) : undefined,
			rate: typeof cfg.rate === "number" ? cfg.rate : undefined,
			signal,
		});
		if (!isCurrent()) throw new Error("Canvas speech execution was cancelled");
		const format = audio.format as CanvasAudioFormat;
		if (cfg.format && String(cfg.format) !== format)
			throw new Error(`TTS engine returned ${format}, expected ${String(cfg.format)}`);
		const media = await writeCanvasAudioMedia(dataDir, graph.id, graph.run!.id, node.id, audio.buffer, format);
		if (!isCurrent()) {
			await rm(media.path, { force: true });
			throw new Error("Canvas speech execution was cancelled");
		}
		if (audio.durationMs) media.durationMs = audio.durationMs;
		return { text: `${text}\n${describeCanvasMedia(media)}`, media, engine: provider, model };
	}
	if (mode !== "stt") throw new Error(`Unsupported speech mode: ${mode}`);
	const input = await resolveSpeechAudio({ dataDir, graph, node, cwd, contractContext });
	const result = await sttService.transcribe({
		audio: input.buffer,
		mime: input.mime,
		engine: provider,
		model,
		lang: cfg.lang ? String(cfg.lang) : undefined,
		allowInstall: false,
		signal,
	});
	if (!isCurrent()) throw new Error("Canvas speech execution was cancelled");
	const media = await writeCanvasAudioMedia(
		dataDir,
		graph.id,
		graph.run!.id,
		node.id,
		input.buffer,
		speechInputFormat(input),
	);
	media.text = result.text;
	if (!isCurrent()) {
		await rm(media.path, { force: true });
		throw new Error("Canvas speech execution was cancelled");
	}
	const text = result.truncated ? `${result.text}\n[Audio transcription truncated at 8 minutes]` : result.text;
	return { text, media, engine: result.engine, model: result.model };
}

function speechInputFormat(input: { path: string; mime: string }): CanvasAudioFormat {
	const extension = extname(input.path).slice(1).toLowerCase();
	if (CANVAS_AUDIO_FORMATS.includes(extension as CanvasAudioFormat)) return extension as CanvasAudioFormat;
	const byMime: Record<string, CanvasAudioFormat> = {
		"audio/wav": "wav",
		"audio/mpeg": "mp3",
		"audio/aac": "aac",
		"audio/ogg": "ogg",
		"audio/mp4": "m4a",
		"audio/flac": "flac",
		"audio/webm": "webm",
	};
	const format = byMime[input.mime];
	if (!format) throw new Error(`Unsupported STT audio format: ${input.mime}`);
	return format;
}

async function resolveSpeechAudio(options: {
	dataDir: string;
	graph: CanvasGraph;
	node: CanvasNode;
	cwd: string;
	contractContext: string;
}): Promise<{ path: string; mime: string; buffer: Buffer }> {
	const { dataDir, graph, node, cwd, contractContext } = options;
	const cfg = node.config ?? {};
	const upstream = graph.edges
		.filter((edge) => edge.targetNodeId === node.id && edge.active !== false)
		.map((edge) => graph.nodes.find((item) => item.id === edge.sourceNodeId)?.artifact)
		.find((artifact) => artifact?.runId === graph.run?.id && artifact?.media?.kind === "audio")?.media;
	const declared = graph.run?.input?.files?.find(
		(file) => file.mime?.startsWith("audio") || MIME_BY_EXT[extname(file.path)],
	);
	const embedded = contractContext.match(/\[audio\]\s+([^\n]+?)\s+\(/)?.[1];
	const rawPath = cfg.inputPath ? String(cfg.inputPath) : upstream?.path || declared?.path || embedded;
	if (!rawPath) throw new Error("STT node has no audio input");
	const normalized = resolve(cwd, rawPath);
	const trustedDeclared = declared && resolve(cwd, declared.path) === normalized;
	if (!trustedDeclared && !isInsideRoots(rawPath, [cwd, `${dataDir}/canvas/media`], cwd))
		throw new Error(`STT audio path is outside the workspace: ${rawPath}`);
	const info = await stat(normalized);
	if (!info.isFile()) throw new Error(`STT audio path is not a file: ${rawPath}`);
	if (info.size > MAX_AUDIO_BYTES) throw new Error("STT audio exceeds 25 MiB");
	const buffer = await readFileBufferRetry(normalized);
	const mime = upstream?.mime || declared?.mime || MIME_BY_EXT[extname(normalized).toLowerCase()];
	if (!mime) throw new Error(`Cannot determine STT audio MIME type: ${rawPath}`);
	return { path: normalized, mime, buffer };
}
