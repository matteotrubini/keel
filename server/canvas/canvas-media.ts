import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { writeAtomic } from "../atomic-file.js";
import { isInsideRoots } from "../core/runtime/path-boundary.js";
import type { CanvasMediaRef } from "../protocol.js";

const MEDIA_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
export const CANVAS_AUDIO_FORMATS = ["wav", "mp3", "aac", "ogg", "pcm", "silk", "m4a", "mp4", "flac", "webm"] as const;
export type CanvasAudioFormat = (typeof CANVAS_AUDIO_FORMATS)[number];

const MIME_BY_FORMAT: Record<CanvasAudioFormat, string> = {
	wav: "audio/wav",
	mp3: "audio/mpeg",
	aac: "audio/aac",
	ogg: "audio/ogg",
	pcm: "audio/L16",
	silk: "audio/silk",
	m4a: "audio/mp4",
	mp4: "audio/mp4",
	flac: "audio/flac",
	webm: "audio/webm",
};

export function canvasAudioMime(format: string): string {
	if (!CANVAS_AUDIO_FORMATS.includes(format as CanvasAudioFormat))
		throw new Error(`Unsupported audio format: ${format}`);
	return MIME_BY_FORMAT[format as CanvasAudioFormat];
}

export function canvasMediaRoot(dataDir: string): string {
	return join(dataDir, "canvas", "media");
}

export async function writeCanvasAudioMedia(
	dataDir: string,
	graphId: string,
	runId: string,
	nodeId: string,
	buffer: Uint8Array,
	format: CanvasAudioFormat,
): Promise<CanvasMediaRef> {
	if (!MEDIA_ID_RE.test(graphId) || !MEDIA_ID_RE.test(runId) || !MEDIA_ID_RE.test(nodeId))
		throw new Error("Invalid canvas media identity");
	if (!buffer.byteLength) throw new Error("Canvas audio is empty");
	const dir = join(canvasMediaRoot(dataDir), graphId, runId);
	mkdirSync(dir, { recursive: true });
	const file = `${nodeId}-${randomUUID()}.${format}`;
	const path = join(dir, file);
	await writeAtomic(path, Buffer.from(buffer));
	const media: CanvasMediaRef = {
		kind: "audio",
		path,
		mime: canvasAudioMime(format),
		bytes: buffer.byteLength,
		sha256: createHash("sha256").update(buffer).digest("hex"),
	};
	return media;
}

export function resolveCanvasMediaFile(dataDir: string, graphId: string, runId: string, file: string): string | null {
	if (!MEDIA_ID_RE.test(graphId) || !MEDIA_ID_RE.test(runId)) return null;
	if (!file || file !== basename(file) || !/^[A-Za-z0-9._-]{1,160}$/.test(file)) return null;
	const root = resolve(canvasMediaRoot(dataDir));
	const path = resolve(root, graphId, runId, file);
	if (!isInsideRoots(path, [root]) || !existsSync(path) || !statSync(path).isFile()) return null;
	return path;
}

export function describeCanvasMedia(media: CanvasMediaRef): string {
	const duration = media.durationMs ? `, ${(media.durationMs / 1000).toFixed(1)}s` : "";
	return `[audio] ${media.path} (${media.mime}, ${media.bytes} bytes${duration}, sha256:${media.sha256})`;
}
