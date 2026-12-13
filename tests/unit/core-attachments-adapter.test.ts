import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createCoreAttachments } from "../../server/core-attachments-adapter.js";
import { initAttachmentStore } from "../../server/attachment-store.js";
import type { AttachmentContext } from "../../server/core/runtime/contracts/attachments.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function context(storeDir: string): AttachmentContext {
	const session = {
		model: { input: ["image"], name: "vision-test" },
		modelRuntime: null,
	} as unknown as AgentSession;
	return {
		clientId: "test-client",
		cwd: storeDir,
		emit: () => {},
		settings: {
			visionBridgeEnabled: false,
			visionBridgeModel: null,
			visionBridgePromptMode: "append",
			visionBridgePrompt: "",
		} as AttachmentContext["settings"],
		session,
	};
}

describe("core attachments · 多附件内容寻址", () => {
	it("多张图片与多个文件都落 CAS，队列只返回可恢复引用", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-core-attachments-"));
		dirs.push(dir);
		initAttachmentStore(dir);
		const port = createCoreAttachments();
		const parts = await port.prepare(context(dir), [
			{
				path: "",
				name: "a.png",
				mimeType: "image/png",
				imageData: Buffer.from("image-a").toString("base64"),
			},
			{
				path: "",
				name: "b.png",
				mimeType: "image/png",
				imageData: Buffer.from("image-b").toString("base64"),
			},
			{
				path: "",
				name: "one.txt",
				mimeType: "text/plain",
				fileData: Buffer.from("one").toString("base64"),
			},
			{
				path: "",
				name: "two.txt",
				mimeType: "text/plain",
				fileData: Buffer.from("two").toString("base64"),
			},
		]);

		expect(parts.images).toHaveLength(2);
		expect(parts.queuedImages).toHaveLength(2);
		expect(parts.queuedAttachments).toHaveLength(4);
		expect(parts.queuedImages.map((image) => image.name)).toEqual(["a.png", "b.png"]);
		expect(parts.queuedAttachments.map((attachment) => attachment.name)).toEqual([
			"a.png",
			"b.png",
			"one.txt",
			"two.txt",
		]);
		expect(parts.queuedAttachments.every((attachment) => attachment.attachmentHash)).toBe(true);
		expect(parts.queuedAttachments.every((attachment) => !("imageData" in attachment))).toBe(true);
		expect(parts.queuedAttachments.every((attachment) => !("fileData" in attachment))).toBe(true);
		expect(parts.textAsides.filter((text) => text.includes("<file path="))).toHaveLength(2);

		const hydrated = await port.hydrateImages(parts.queuedImages);
		expect(hydrated.map((image) => Buffer.from(image.data, "base64").toString())).toEqual(["image-a", "image-b"]);
	});

	it("工作区图片路径也按实际 image 块另存哈希，重投不依赖文件仍在原处", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-core-attachments-path-"));
		dirs.push(dir);
		initAttachmentStore(dir);
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlKAAAAAASUVORK5CYII=",
			"base64",
		);
		writeFileSync(join(dir, "screen.png"), png);
		const port = createCoreAttachments();
		const parts = await port.prepare(context(dir), [{ path: "screen.png", name: "screen.png" }]);
		expect(parts.images).toHaveLength(1);
		expect(parts.queuedImages).toHaveLength(1);
		expect(parts.queuedAttachments[0]).toMatchObject({
			attachmentHash: parts.queuedImages[0]?.attachmentHash,
			attachmentUrl: "/api/attachment/" + parts.queuedImages[0]?.attachmentHash,
		});
		rmSync(join(dir, "screen.png"));
		const hydrated = await port.hydrateImages(parts.queuedImages);
		expect(hydrated.map((image) => image.data)).toEqual([png.toString("base64")]);
	});
});
