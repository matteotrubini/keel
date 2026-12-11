/**
 * Codex 目录（`codex-catalog.ts`）的守卫：探测映射、模型 id 归一化、思考档夹取、模型表筛选。
 *
 * app-server 传输删除后，原来 `codex-driver.test.ts` 里属于「目录」的几条断言搬到这里，
 * 其余（JSON-RPC / turn / item 事件）随传输一起删除。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { probeMock } = vi.hoisted(() => ({ probeMock: vi.fn() }));
vi.mock("../../server/engine-cli.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../server/engine-cli.js")>()),
	probeEngineCliVersion: probeMock,
}));

import { CodexCatalog, probeCodex } from "../../server/universal/drivers/codex-catalog.js";

let agentDir = "";

beforeEach(() => {
	probeMock.mockReset();
	agentDir = mkdtempSync(join(tmpdir(), "pi-codex-catalog-"));
});

afterEach(() => {
	try {
		rmSync(agentDir, { recursive: true, force: true });
	} catch {}
});

describe("probeCodex", () => {
	it.each(["codex 1.2.3", "codex-cli 1.2.3"])("uses the common version probe for %s", async (version) => {
		probeMock.mockResolvedValue({ available: true, version });
		await expect(probeCodex("/custom path/codex.cmd")).resolves.toEqual({ available: true, version: "1.2.3" });
		expect(probeMock).toHaveBeenCalledExactlyOnceWith("codex", "/custom path/codex.cmd", false);
	});

	it("returns common probe failures unchanged", async () => {
		probeMock.mockResolvedValue({ available: false, error: "not installed" });
		await expect(probeCodex()).resolves.toEqual({ available: false, error: "not installed" });
		expect(probeMock).toHaveBeenCalledExactlyOnceWith("codex", undefined, false);
	});
});

describe("CodexCatalog 模型与思考档", () => {
	it("模型 id 归一化：`codex/` 前缀只存在于设置里，目录存裸 id", async () => {
		const catalog = new CodexCatalog(agentDir);
		await catalog.setModel("codex/custom-model");
		expect(catalog.currentModel).toBe("custom-model");
	});

	it("思考档没有发现结果时回落到内置五档，并把越界档位夹到默认", async () => {
		const catalog = new CodexCatalog(agentDir);
		expect(catalog.getSupportedThinkingLevels()).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
		expect(catalog.getDefaultThinkingLevel()).toBe("medium");
		catalog.setThinkingLevel("off");
		expect(catalog.currentEffort).toBe("medium");
		catalog.setThinkingLevel("high");
		expect(catalog.currentEffort).toBe("high");
	});

	it("只收 openai-responses 的自定义模型：推理端点进表，chat 端点不进", async () => {
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					magpie: {
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:3425/v1",
						apiKey: "local-key",
						models: [{ id: "chat-only", name: "Chat Only" }],
					},
					resp: {
						api: "openai-responses",
						baseUrl: "https://api.example.com/v1",
						apiKey: "resp-key",
						models: [{ id: "resp-model", name: "Responses Model" }],
					},
				},
			}),
			"utf8",
		);
		const rows = await new CodexCatalog(agentDir, { agentDir }).listModels();
		const ids = rows.map((row) => row.id);
		expect(ids).toContain("default");
		expect(ids).not.toContain("magpie/chat-only");
		expect(ids).toContain("resp/resp-model");
	});
});
