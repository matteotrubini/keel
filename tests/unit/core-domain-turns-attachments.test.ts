import { describe, expect, it } from "vitest";
import { prepareUserTurn } from "../../server/core/runtime/domains/turns/attachments.js";
import type {
	AttachmentContext,
	AttachmentsPort,
	PreparedAttachmentParts,
} from "../../server/core/runtime/contracts/attachments.js";
import type { PromptAttachment } from "../../server/core/runtime/protocol.js";

const CTX: AttachmentContext = {
	clientId: "c1",
	cwd: "/work",
	emit: () => {},
	settings: {} as never,
	getLang: () => "zh",
};

function attachment(path: string): PromptAttachment {
	return { path, mode: "reference" };
}

type PortParts = Omit<PreparedAttachmentParts, "queuedImages" | "queuedAttachments"> &
	Partial<Pick<PreparedAttachmentParts, "queuedImages" | "queuedAttachments">>;

function port(parts: PortParts): AttachmentsPort {
	return {
		prepare: async (_ctx, attachments) => ({
			queuedImages: parts.queuedImages ?? [],
			queuedAttachments:
				parts.queuedAttachments ??
				attachments.map(({ imageData: _imageData, fileData: _fileData, ...attachment }) => attachment),
			images: parts.images,
			textAsides: parts.textAsides,
			imageNames: parts.imageNames,
			quotes: parts.quotes,
		}),
		hydrateImages: async () => [],
	};
}

describe("domains/turns · 当前轮统一附件载荷", () => {
	it("文件引用并入当前用户消息，不再产生 nextTurn 旁注", async () => {
		const result = await prepareUserTurn({
			text: "读这两个文件",
			port: port({
				images: [],
				textAsides: ['<file path="a.ts" />', '<file path="b.ts" />'],
				imageNames: [],
				quotes: [],
			}),
			ctx: CTX,
			attachments: [attachment("a.ts"), attachment("b.ts")],
		});
		expect(result.visibleText).toBe("读这两个文件");
		expect(result.text).toContain("读这两个文件");
		expect(result.text).toContain('<file path="a.ts" />');
		expect(result.text).toContain('<file path="b.ts" />');
		expect(result.images).toEqual([]);
		expect(result.attachments).toHaveLength(2);
	});

	it("图片进入同一个 TurnInput，等待插队或追问时也不会漂到下一轮", async () => {
		const image = { type: "image" as const, data: "base64-image", mimeType: "image/png" };
		const result = await prepareUserTurn({
			text: "看看这张图",
			port: port({ images: [image], textAsides: [], imageNames: ["shot.png"], quotes: [] }),
			ctx: CTX,
			attachments: [{ path: "", name: "shot.png", imageData: image.data, mimeType: image.mimeType }],
		});
		expect(result.images).toEqual([image]);
		expect(result.text).toContain('<attached-image name="shot.png" />');
	});

	it("视觉桥转写与引用保持原顺序，只有附件无正文也成立", async () => {
		const quote = { text: "const x = 1", messageId: "m1", role: "assistant" };
		const result = await prepareUserTurn({
			text: "",
			port: port({
				images: [],
				textAsides: ["", "<vision-bridge>\n报错截图\n</vision-bridge>"],
				imageNames: ["error.png"],
				quotes: [quote],
			}),
			ctx: CTX,
			attachments: [{ path: "", mode: "quote", quote }],
		});
		expect(result.visibleText).toBe("");
		expect(result.text).toContain('<attached-image name="error.png" />');
		expect(result.text).toContain("<vision-bridge>");
		expect(result.text).toContain("<quoted-text>");
	});

	it("没有附件时不打开端口，保持原正文", async () => {
		let called = false;
		const result = await prepareUserTurn({
			text: "你好",
			port: {
				prepare: async () => ((called = true), {} as PreparedAttachmentParts),
				hydrateImages: async () => [],
			},
			ctx: CTX,
		});
		expect(called).toBe(false);
		expect(result.text).toBe("你好");
	});

	it("附件通道未接线时明确告警，正文仍可发送", async () => {
		const notices: string[] = [];
		const result = await prepareUserTurn({
			text: "正文",
			ctx: CTX,
			attachments: [attachment("a.txt")],
			notice: (_level, text) => void notices.push(text),
		});
		expect(result.text).toBe("正文");
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("未随这条消息发出");
	});
});
