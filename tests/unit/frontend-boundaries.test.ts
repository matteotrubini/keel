/**
 * 前端分层与共享边界守卫：
 * 1. `web -> server` 运行时导入受 allowlist 冻结，禁止新增未授权直连；
 * 2. `features/` 与 `components/` 不反向依赖 `app/` 或 `App.tsx`；
 * 3. `styles.css` 新增 `@import "./styles/..."` 必须显式归入 `layer(...)`。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_SRC = join(ROOT, "web", "src");

/**
 * 存量 `web -> server` 运行时导入 allowlist（只许删减，禁止新增）。
 * `import type` 与类型查询 `import("...").T` 不计入运行时依赖。
 */
const WEB_SERVER_RUNTIME_ALLOWLIST: Record<string, readonly string[]> = {
	// P3 搬家后：以下文件引到的运行时模块改住在 server/core/runtime。
	"web/src/bash-danger.tsx": ["server/core/runtime/approval-default-rules.ts"],
	"web/src/bg-task-notification.ts": ["server/core/runtime/protocol-background.ts"],
	"web/src/components/BgTasksModal.tsx": ["server/core/runtime/protocol-background.ts"],
	"web/src/components/EnginePicker.tsx": ["server/core/runtime/engine-catalog.ts"],
	"web/src/components/ImportConversationsModal.tsx": [
		"server/core/runtime/engine-catalog.ts",
		"server/conversation-import/types.ts",
	],
	"web/src/components/SlashHelpModal.tsx": ["server/core/runtime/engine-catalog.ts"],
	"web/src/components/settings/ModelsTab.tsx": ["server/core/runtime/engine-catalog.ts"],
	"web/src/components/settings/ToolBridgeSettings.tsx": ["server/core/runtime/tool-catalog.ts"],
	"web/src/features/sidebar/components/HandoffMenu.tsx": [
		"server/core/runtime/engine-catalog.ts",
		"server/universal/handoff.ts",
	],
	"web/src/features/sidebar/components/ProjectsSection.tsx": ["server/core/runtime/engine-catalog.ts"],
	"web/src/features/sidebar/project-tree.ts": ["server/core/runtime/conversation-rows.ts"],
	"web/src/search-folded.ts": ["server/core/runtime/tool-args-text.ts"],
	"web/src/state/chat/navigation-ops/ops.ts": ["server/core/runtime/scope.ts"],
	"web/src/thinking-levels.ts": ["server/core/runtime/thinking-levels.ts"],
	"web/src/tool-args.ts": ["server/core/runtime/tool-args-text.ts"],
	"web/src/app/use-chat-attachments.ts": ["server/text-quote.ts"],
	"web/src/browser-tab-reference.ts": ["server/text-quote.ts"],
	"web/src/components/BarItem.tsx": ["server/tool-manager.ts"],
	"web/src/components/GroupDeliveries.tsx": ["server/device-center/delivery-subject.ts"],
	"web/src/components/GroupIntegration.tsx": ["server/device-center/delivery-subject.ts"],
	"web/src/components/Message.tsx": ["server/text-quote.ts"],
	"web/src/components/MessageList.tsx": ["server/text-quote.ts"],
	"web/src/components/PluginManagerModal.tsx": ["server/builtin-modules.ts"],
	"web/src/components/PluginMenu.tsx": ["server/builtin-modules.ts"],
	"web/src/components/SettingsModal.tsx": ["server/builtin-modules.ts", "server/tool-manager.ts"],
	"web/src/components/ToolCallBlock.tsx": ["server/tool-manager.ts"],
	"web/src/components/TopBar.tsx": ["server/tool-manager.ts"],
	"web/src/components/canvas/canvas-i18n.ts": ["server/canvas/canvas-runtime-messages.ts"],
	"web/src/components/canvas/canvas-state.ts": ["server/canvas/canvas-runtime-messages.ts"],
	"web/src/components/desktop-clipboard-control.tsx": [
		"server/device-center/desktop-clipboard-dialog.ts",
		"server/device-center/desktop-clipboard-manual.ts",
		"server/device-center/desktop-clipboard-status.ts",
		"server/device-center/desktop-preferences.ts",
	],
	"web/src/components/desktop-files-control.tsx": [
		"server/device-center/desktop-file-manager.ts",
		"server/device-center/desktop-files-bridge.ts",
		"server/device-center/desktop-files-browser.ts",
		"server/device-center/desktop-files-protocol.ts",
	],
	"web/src/components/settings/SkillsTab.tsx": ["server/tool-manager.ts"],
	"web/src/desktop-clipboard-bridge.ts": ["server/device-center/desktop-clipboard-bridge.ts"],
	"web/src/device-access.ts": ["server/device-center/device-label.ts"],
	"web/src/features/messages/blocks/ContentBlock.tsx": ["server/tool-manager.ts"],
	"web/src/features/messages/use-message-edit.ts": ["server/text-quote.ts"],
	"web/src/group-attention.ts": ["server/device-center/delivery-subject.ts"],
	"web/src/group-desktop.ts": ["server/device-center/device-label.ts"],
	"web/src/optimistic-queue.ts": ["server/text-quote.ts", "server/core/runtime/queue-utils.ts"],
	"web/src/preset-plugins.ts": ["server/preset-plugin-dependencies.ts"],
	"web/src/protocol-version.ts": ["server/protocol-version.ts"],
	"web/src/question-attachments.ts": ["server/text-quote.ts"],
	"web/src/quiet-fold.ts": ["server/tool-manager.ts"],
	"web/src/terminal-bridge.ts": ["server/terminal-query.ts"],
	"web/src/terminal-quote.ts": ["server/text-quote.ts"],
	"web/src/types.ts": ["server/protocol.ts"],
	"web/src/ui-slots.ts": ["server/builtin-modules.ts"],
	"web/src/use-desktop-preferences.ts": ["server/device-center/desktop-preferences.ts"],
	"web/src/use-desktop-theme.ts": ["server/device-center/desktop-theme.ts"],
};

function walkTs(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkTs(full, out);
		else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
	}
	return out;
}

function runtimeImportSpecifiers(source: string): string[] {
	const out: string[] = [];
	const re = /^(?!\s*import\s+type\b)(?:\s*(?:import|export)\s+[^;\n]*?\bfrom\s*|\s*import\s*\(\s*)["']([^"']+)["']/gm;
	for (const m of source.matchAll(re)) out.push(m[1]);
	return out;
}

function resolveRepoTs(file: string, spec: string): string | undefined {
	if (!spec.startsWith(".")) return undefined;
	const abs = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
	const rel = relative(ROOT, abs).split(sep).join("/");
	return rel.endsWith(".ts") || rel.endsWith(".tsx") ? rel : `${rel}.ts`;
}

describe("前端分层与共享边界守卫", () => {
	it("web/src 不新增未授权的 server/ 运行时导入，且 allowlist 无陈旧条目", () => {
		const actual: Record<string, Set<string>> = {};
		for (const file of walkTs(WEB_SRC)) {
			const rel = relative(ROOT, file).split(sep).join("/");
			const src = readFileSync(file, "utf8");
			for (const spec of runtimeImportSpecifiers(src)) {
				if (!spec.includes("server/")) continue;
				const target = resolveRepoTs(file, spec);
				if (!target) continue;
				(actual[rel] ??= new Set()).add(target);
			}
		}

		const unauthorized: string[] = [];
		for (const [file, targets] of Object.entries(actual)) {
			const allowed = new Set(WEB_SERVER_RUNTIME_ALLOWLIST[file] ?? []);
			for (const target of targets) {
				if (!allowed.has(target)) unauthorized.push(`${file} -> ${target}`);
			}
		}
		expect(unauthorized, `发现未授权的 web -> server 运行时导入：\n${unauthorized.join("\n")}`).toEqual([]);

		const stale: string[] = [];
		for (const [file, targets] of Object.entries(WEB_SERVER_RUNTIME_ALLOWLIST)) {
			const present = actual[file] ?? new Set();
			for (const target of targets) {
				if (!present.has(target)) stale.push(`${file} -> ${target}`);
			}
		}
		expect(stale, `allowlist 存在已迁移的陈旧条目，请同步删减：\n${stale.join("\n")}`).toEqual([]);
	});

	it("web/src/features 与 web/src/components 不反向依赖 web/src/app 或 App.tsx", () => {
		const violations: string[] = [];
		for (const sub of ["features", "components"]) {
			for (const file of walkTs(join(WEB_SRC, sub))) {
				const rel = relative(ROOT, file).split(sep).join("/");
				const src = readFileSync(file, "utf8");
				for (const spec of runtimeImportSpecifiers(src)) {
					const target = resolveRepoTs(file, spec);
					if (!target) continue;
					if (target.startsWith("web/src/app/") || target === "web/src/App.ts" || target === "web/src/App.tsx") {
						violations.push(`${rel} -> ${target}`);
					}
				}
			}
		}
		expect(violations, `features/components 不得反向依赖 app/ 或 App.tsx：\n${violations.join("\n")}`).toEqual([]);
	});

	it("styles.css 所有 ./styles/ 子样式必须通过 layer(...) 导入", () => {
		const css = readFileSync(join(WEB_SRC, "styles.css"), "utf8");
		const imports = [...css.matchAll(/^@import\s+["']([^"']+)["']([^;]*);/gm)];
		const unlayered = imports
			.filter((m) => m[1].startsWith("./styles/") && !/\blayer\([^)]+\)/.test(m[2]))
			.map((m) => m[0]);
		expect(unlayered, `以下子样式缺少 layer(...) 声明：\n${unlayered.join("\n")}`).toEqual([]);
	});
});
