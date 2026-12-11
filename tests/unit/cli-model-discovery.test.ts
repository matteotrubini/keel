import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliModelDiscoveryStore } from "../../server/universal/cli-model-discovery.js";
import { parseCodexModelsCache } from "../../server/universal/drivers/codex-catalog.js";
import { groupAgyModels } from "../../server/universal/drivers/agy-catalog.js";
import { formatBadge } from "../../plugins/quota-watch/badge.mjs";
import { collect as collectAgyQuota } from "../../plugins/quota-watch/providers/agy.mjs";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("cli model discovery", () => {
	it("parses Codex models_cache capabilities without fabricating 200k context", () => {
		const raw = JSON.stringify({
			models: [
				{
					slug: "gpt-5.4",
					display_name: "GPT-5.4",
					supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
					default_reasoning_level: "medium",
					input_modalities: ["text", "image"],
					context_window: 1050000,
				},
				{
					slug: "gpt-5-mini",
					display_name: "GPT-5 Mini",
				},
			],
		});
		const models = parseCodexModelsCache(raw);
		expect(models).toHaveLength(2);
		expect(models[0]).toMatchObject({
			id: "gpt-5.4",
			name: "GPT-5.4",
			supportedThinkingLevels: ["low", "medium", "high"],
			defaultThinkingLevel: "medium",
			input: ["text", "image"],
			vision: true,
			contextWindow: 1050000,
			contextWindowSource: "discovered",
		});
		expect(models[1].contextWindow).toBeUndefined();
		expect(models[1].contextWindowSource).toBe("unknown");
	});

	it("groups Antigravity thinking variants while preserving Orchestrator", () => {
		const { models, variantToBase } = groupAgyModels([
			{ id: "default", name: "Antigravity config default" },
			{ id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
			{ id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
			{ id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
			{ id: "orchestrator-high", name: "Orchestrator (High)" },
		]);
		expect(models.map((m) => m.id)).toEqual(["default", "gemini-4-hydrogen", "orchestrator-high"]);
		const hydrogen = models.find((m) => m.id === "gemini-4-hydrogen")!;
		expect(hydrogen.supportedThinkingLevels).toEqual(["low", "medium", "high"]);
		expect(hydrogen.defaultThinkingLevel).toBe("medium");
		expect(hydrogen.thinkingVariants).toEqual({
			low: "gemini-4-hydrogen-low",
			medium: "gemini-4-hydrogen-medium",
			high: "gemini-4-hydrogen-high",
		});
		expect(variantToBase.get("gemini-4-hydrogen-high")).toEqual({
			baseId: "gemini-4-hydrogen",
			level: "high",
		});
	});

	it("preserves cache on failure and retains manual overrides across refresh", () => {
		const dir = mkdtempSync(join(tmpdir(), "keel-cli-discovery-"));
		tempDirs.push(dir);
		const store = new CliModelDiscoveryStore(dir);

		store.recordSuccess("codex", [{ id: "gpt-5.4", name: "GPT-5.4", contextWindow: 1050000 }]);
		store.setOverride("codex", "gpt-5.4", { contextWindow: 500000 });

		const refreshed = store.recordSuccess("codex", [{ id: "gpt-5.4", name: "GPT-5.4", contextWindow: 1050000 }]);
		expect(refreshed.status).toBe("ok");
		expect(refreshed.models[0].contextWindow).toBe(500000);
		expect(refreshed.models[0].contextWindowSource).toBe("override");

		const stale = store.recordFailure("codex", "cli timeout");
		expect(stale.status).toBe("stale");
		expect(stale.error).toBe("cli timeout");
		expect(stale.models).toHaveLength(1);
		expect(stale.models[0].contextWindow).toBe(500000);
	});
});

describe("quota-watch agy 来源", () => {
	it("没有 agy 登录态时报「未登录」，不凭空造一个 0%，也不出网", async () => {
		const dir = mkdtempSync(join(tmpdir(), "keel-agy-empty-"));
		tempDirs.push(dir);
		let fetched = 0;
		const host = {
			net: {
				fetch: async () => {
					fetched += 1;
					return { ok: false, status: 500, text: "" };
				},
			},
		};
		const res = await collectAgyQuota({ host, home: dir });
		expect(res.status).toBe("signed-out");
		expect(res.windows).toEqual([]);
		expect(fetched).toBe(0);
		// 底栏给「未登录」占位，而不是一个看起来健康的数字
		expect(formatBadge({ providers: [res] }, "agy", true).badge).toBe("—");
	});
});
