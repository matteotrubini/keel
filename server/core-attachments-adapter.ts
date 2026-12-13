import { createHash } from "node:crypto";
import { extname } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AttachmentContext, AttachmentsPort } from "./core/runtime/contracts/attachments.js";
import type { PromptAttachment, QueuedImageRef, QueuedPromptAttachment } from "./protocol.js";
import { readAttachment, saveAttachment } from "./attachment-store.js";
import { uploadLimitBytes, MAX_INLINE_IMAGE_BYTES } from "./payload-limits.js";
import { buildAttachmentMessages } from "./attachments.js";
import { extractStreamingPayload } from "./text-quote.js";
import type { ServerLang } from "./i18n.js";

const BASE64_DATA = /^data:[^;,]+;base64,/i;

function inlineBytes(att: PromptAttachment): { buffer: Buffer; mimeType: string } | undefined {
	const encoded = (att.imageData ?? att.fileData ?? "").trim().replace(BASE64_DATA, "");
	if (!encoded) return undefined;
	return {
		buffer: Buffer.from(encoded, "base64"),
		mimeType: att.mimeType || att.imageData?.match(/^data:([^;,]+)/i)?.[1] || "application/octet-stream",
	};
}

/**
 * 线上首次上传仍可携带内联 base64，但进入附件端口后立刻落到内容寻址存储。
 * 返回给当前轮和队列的只有哈希引用，后续撤回、重投与多附件处理共用这一份。
 */
async function normalizeAttachments(
	attachments: readonly PromptAttachment[],
	settings: AttachmentContext["settings"],
): Promise<{ build: PromptAttachment[]; queued: QueuedPromptAttachment[] }> {
	const normalized = await Promise.all(
		attachments.map(async (att) => {
			const { imageData: _imageData, fileData: _fileData, ...light } = att;
			if (att.attachmentHash) return { build: light, queued: light };
			const inline = inlineBytes(att);
			if (!inline) return { build: light, queued: light };
			if (inline.buffer.length === 0) return { build: att, queued: undefined };
			const overImageLimit = Boolean(att.imageData && inline.buffer.length > MAX_INLINE_IMAGE_BYTES);
			const overFileLimit = Boolean(!att.imageData && inline.buffer.length > uploadLimitBytes(settings, "chat"));
			if (overImageLimit || overFileLimit) return { build: att, queued: undefined };
			const ext = att.name ? extname(att.name) : "";
			const preferredExt = /^\.[A-Za-z0-9]{1,10}$/.test(ext) ? ext : undefined;
			const stored = await saveAttachment(inline.buffer, inline.mimeType, preferredExt);
			const ref = {
				...light,
				attachmentHash: stored.hash,
				attachmentUrl: stored.url,
				mimeType: stored.mimeType,
				size: stored.size,
			};
			return { build: ref, queued: ref };
		}),
	);
	return {
		build: normalized.map((item) => item.build),
		queued: normalized.flatMap((item) => (item.queued ? [item.queued] : [])),
	};
}

async function queuedImagesOf(
	images: readonly { data: string; mimeType: string }[],
	imageNames: readonly string[],
	attachments: readonly QueuedPromptAttachment[],
): Promise<{ images: QueuedImageRef[]; attachments: QueuedPromptAttachment[] }> {
	const byHash = new Map<string, QueuedPromptAttachment[]>();
	const byName = new Map<string, number[]>();
	for (const [index, attachment] of attachments.entries()) {
		const name = attachment.name?.trim();
		const looksLikeImage =
			attachment.mimeType?.startsWith("image/") ||
			[name, attachment.path].some((value) => (value ? /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(value) : false));
		if (!looksLikeImage) continue;
		if (attachment.attachmentHash) {
			const list = byHash.get(attachment.attachmentHash) ?? [];
			list.push(attachment);
			byHash.set(attachment.attachmentHash, list);
		}
		if (name) byName.set(name, [...(byName.get(name) ?? []), index]);
	}
	const queuedAttachments = [...attachments];
	const queuedImages: QueuedImageRef[] = [];
	for (const [index, image] of images.entries()) {
		const buffer = Buffer.from(image.data, "base64");
		const hash = createHash("sha256").update(buffer).digest("hex");
		const name = imageNames[index];
		const nameIndex = name ? (byName.get(name)?.shift() ?? -1) : -1;
		const byNameAttachment = nameIndex >= 0 ? queuedAttachments[nameIndex] : undefined;
		const attachment = byHash.get(hash)?.shift() ?? byNameAttachment;
		const attachmentHash = attachment?.attachmentHash ?? (await saveAttachment(buffer, image.mimeType)).hash;
		const attachmentUrl = attachment?.attachmentUrl ?? "/api/attachment/" + attachmentHash;
		if (nameIndex >= 0 && !queuedAttachments[nameIndex]?.attachmentHash) {
			queuedAttachments[nameIndex] = {
				...queuedAttachments[nameIndex]!,
				attachmentHash,
				attachmentUrl,
				mimeType: queuedAttachments[nameIndex]!.mimeType ?? image.mimeType,
				size: buffer.length,
			};
		}
		queuedImages.push({
			attachmentHash,
			mimeType: image.mimeType,
			...(name ? { name } : {}),
		});
	}
	return { images: queuedImages, attachments: queuedAttachments };
}
/**
 * 宿主侧适配器：把附件叶子产出的 custom messages 规范化为当前轮可直接投递的正文与图片。
 *
 * 路径归一、引用区间、终端引用和视觉桥仍在 `server/attachments.ts`。内联上传先落 CAS，
 * 内核只拿当前轮图片与无 base64 的队列引用。
 */
export function createCoreAttachments(): AttachmentsPort {
	return {
		prepare: async (ctx, attachments) => {
			const session = ctx.session as AgentSession | undefined;
			if (!session) {
				return {
					images: [],
					textAsides: [],
					imageNames: [],
					quotes: [],
					queuedImages: [],
					queuedAttachments: [],
				};
			}
			const normalized = await normalizeAttachments(attachments, ctx.settings);
			const queuedAttachments = normalized.queued;
			const asides = await buildAttachmentMessages(
				{
					cwd: ctx.cwd,
					clientId: ctx.clientId,
					emit: (msg) => ctx.emit(msg),
					settings: ctx.settings,
					session,
					getLang: () => (ctx.getLang?.() ?? "zh") as ServerLang,
					...(ctx.resolveTerminal ? { resolveTerminal: (id: string) => ctx.resolveTerminal?.(id) } : {}),
				},
				normalized.build,
			);
			const model = session.model as { input?: readonly string[]; name?: string; id?: string } | undefined;
			const payload = extractStreamingPayload(
				asides,
				[],
				model?.input?.includes("image") ?? false,
				model?.name ?? model?.id ?? "unknown",
			);
			const queued = await queuedImagesOf(payload.promptImages, payload.imageNames, queuedAttachments);
			return {
				images: payload.promptImages,
				textAsides: payload.textAsides,
				imageNames: payload.imageNames,
				quotes: payload.quotes,
				queuedImages: queued.images,
				queuedAttachments: queued.attachments,
			};
		},
		hydrateImages: async (images, notice) => {
			const out = [];
			for (const image of images) {
				const stored = await readAttachment(image.attachmentHash);
				if (!stored) {
					notice?.(
						"warning",
						`队列图片已不可读取，已跳过：${image.name ?? "image"}`,
						`Queued image is no longer readable and was skipped: ${image.name ?? "image"}`,
					);
					continue;
				}
				out.push({
					type: "image" as const,
					data: stored.buffer.toString("base64"),
					mimeType: image.mimeType || stored.mimeType,
				});
			}
			return out;
		},
	};
}
