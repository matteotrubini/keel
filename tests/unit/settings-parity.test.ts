import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLIENT_SETTINGS_KEYS, pickSetSettingsPayload } from "../../server/core/runtime/domains/settings/patch.js";
import { ClientStateStore } from "../../server/client-state.js";
import { commitSettingsPatch } from "../../server/settings-commit.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("settings single-source parity", () => {
	it("pickSetSettingsPayload forwards all client settings keys including previously dropped fields", () => {
		const raw: Record<string, unknown> = {
			type: "set_settings",
			unknownGarbage: 123,
			_promptPluginDevConfigured: true,
			internalMcpEnabled: false,
			toolBridge: { engine: "dsh", enabled: true, disabledHostTools: [], disabledPluginTools: [] },
			chatUploadMaxMb: 12,
			workspaceUploadMaxMb: 50,
			folderUploadMaxMb: 16,
			steeringMode: "one-at-a-time",
			followUpMode: "all",
			disabledMarkers: ["m1"],
			quickPhrasesSeeded: true,
		};
		const picked = pickSetSettingsPayload(raw);
		expect(picked).toEqual({
			internalMcpEnabled: false,
			toolBridge: { engine: "dsh", enabled: true, disabledHostTools: [], disabledPluginTools: [] },
			chatUploadMaxMb: 12,
			workspaceUploadMaxMb: 50,
			folderUploadMaxMb: 16,
			steeringMode: "one-at-a-time",
			followUpMode: "all",
			disabledMarkers: ["m1"],
			quickPhrasesSeeded: true,
		});
		expect(picked).not.toHaveProperty("type");
		expect(picked).not.toHaveProperty("unknownGarbage");
		expect(picked).not.toHaveProperty("_promptPluginDevConfigured");

		// Every public key in CLIENT_SETTINGS_KEYS must pass through pickSetSettingsPayload
		const allPublic: Record<string, unknown> = {};
		for (const key of CLIENT_SETTINGS_KEYS) {
			if (key === "_promptPluginDevConfigured") continue;
			allPublic[key] = true;
		}
		const pickedAll = pickSetSettingsPayload(allPublic);
		expect(Object.keys(pickedAll).sort()).toEqual(Object.keys(allPublic).sort());
	});

	it("commitSettingsPatch persists partial updates without wiping unrelated settings", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-settings-parity-"));
		tempDirs.push(dir);
		const store = new ClientStateStore(join(dir, "client-state.json"));

		commitSettingsPatch(store, "c1", {
			softCapTokens: 80_000,
			softCapByModel: { "gpt-4o": 64_000 },
			retryMaxAttempts: 9,
			autoCompactionInstructions: "keep summary short",
			reviewDisabledSkills: ["skill-a"],
		});

		const res = commitSettingsPatch(store, "c1", {
			internalMcpEnabled: false,
			questionPresentation: "manual",
			reversePagination: true,
			steeringMode: "one-at-a-time",
			chatUploadMaxMb: 15,
		});

		expect(res.after.internalMcpEnabled).toBe(false);
		expect(res.after.questionPresentation).toBe("manual");
		expect(res.after.reversePagination).toBe(true);
		expect(res.after.steeringMode).toBe("one-at-a-time");
		expect(res.after.chatUploadMaxMb).toBe(15);

		// Unrelated settings must remain intact
		expect(res.after.softCapTokens).toBe(80_000);
		expect(res.after.softCapByModel).toEqual({ "gpt-4o": 64_000 });
		expect(res.after.retryMaxAttempts).toBe(9);
		expect(res.after.autoCompactionInstructions).toBe("keep summary short");
		expect(res.after.reviewDisabledSkills).toEqual(["skill-a"]);
	});
});
