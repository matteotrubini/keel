import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { cwd } from "node:process";
import { describe, expect, it } from "vitest";
import { parseLatestMacYml } from "../../desktop/mac-updater.js";
import {
	DESKTOP_CHANNEL_TAG,
	detectDesktopShellChanges,
	extractAssetFilename,
	parseShellInputsFromBuilderYml,
	rewriteFeedYmlUrls,
} from "../../scripts/lib/desktop-shell-release.mjs";

const root = cwd();
const builderYml = readFileSync(join(root, "desktop/electron-builder.yml"), "utf8");
const workflowYml = readFileSync(join(root, ".github/workflows/desktop-release.yml"), "utf8");

describe("desktop-shell-release: 变更判定单源", () => {
	it("从 desktop/electron-builder.yml 提取纯壳包的 server/packages 闭包与 npm 依赖", () => {
		const inputs = parseShellInputsFromBuilderYml(builderYml);
		expect(inputs.serverFiles.has("server/command-spawn.ts")).toBe(true);
		expect(inputs.serverFiles.has("server/web-build.ts")).toBe(true);
		// command-spawn 已只依赖 native-cli-discovery 及内置模块：壳不再牵连 engine-cli / global-loader /
		// run-process 与 keel 的 engine-catalog（issue #1115 收窄后的真闭包），这几个文件变了也不该重发壳。
		expect(inputs.serverFiles.has("server/engine-cli.ts")).toBe(false);
		expect(inputs.packageFiles.has("server/core/runtime/engine-catalog.ts")).toBe(false);
		expect(inputs.npmPackages.has("electron-updater")).toBe(true);
		expect(inputs.npmPackages.has("jsqr")).toBe(true);
	});

	it("仅改服务端/前端/文档/根版本号/PROTOCOL_VERSION 同步 → 不触发桌面壳构建", () => {
		const basePkg = {
			version: "0.128.0",
			dependencies: { express: "^5.2.1", "electron-updater": "^6.8.9" },
			devDependencies: { electron: "^44.0.0" },
		};
		const headPkg = {
			version: "0.129.0",
			dependencies: { express: "^5.3.0", "electron-updater": "^6.8.9" },
			devDependencies: { electron: "^44.0.0" },
		};
		const baseLock = {
			packages: {
				"node_modules/electron": { version: "44.0.0" },
				"node_modules/electron-updater": { version: "6.8.9" },
				"node_modules/express": { version: "5.2.1" },
			},
		};
		const headLock = {
			packages: {
				"node_modules/electron": { version: "44.0.0" },
				"node_modules/electron-updater": { version: "6.8.9" },
				"node_modules/express": { version: "5.3.0" },
			},
		};

		const res = detectDesktopShellChanges({
			changedFiles: [
				"server/index.ts",
				"web/src/App.tsx",
				"server/core/runtime/app/core-engine.ts",
				"desktop/README.md",
				"browser/README.md",
				"desktop/protocol-expectation.ts",
				"CHANGELOG.md",
				"package.json",
				"package-lock.json",
			],
			builderYml,
			basePkg,
			headPkg,
			baseLock,
			headLock,
			baseProtocolExpectation:
				"export const DESKTOP_EXPECTED_PROTOCOL = 65;\nexport const DESKTOP_KERNEL_MIN_SHELL: number | null = 1;\n",
			headProtocolExpectation:
				"export const DESKTOP_EXPECTED_PROTOCOL = 66;\nexport const DESKTOP_KERNEL_MIN_SHELL: number | null = 1;\n",
		});

		expect(res.changed).toBe(false);
		expect(res.reasons).toEqual([]);
	});

	it("改动壳源码、壳闭包 server/packages 文件、minShell 或 Electron/壳依赖 → 触发桌面壳构建", () => {
		expect(
			detectDesktopShellChanges({
				changedFiles: ["desktop/main.ts"],
				builderYml,
			}).changed,
		).toBe(true);

		expect(
			detectDesktopShellChanges({
				changedFiles: ["browser/renderer/shell.ts"],
				builderYml,
			}).changed,
		).toBe(true);

		expect(
			detectDesktopShellChanges({
				changedFiles: ["shared/instance-lock.ts"],
				builderYml,
			}).changed,
		).toBe(true);

		expect(
			detectDesktopShellChanges({
				changedFiles: ["server/web-build.ts"],
				builderYml,
			}),
		).toMatchObject({
			changed: true,
			reasons: [{ file: "server/web-build.ts", category: "shell-closure" }],
		});

		expect(
			detectDesktopShellChanges({
				changedFiles: ["desktop/protocol-expectation.ts"],
				builderYml,
				baseProtocolExpectation:
					"export const DESKTOP_EXPECTED_PROTOCOL = 65;\nexport const DESKTOP_KERNEL_MIN_SHELL: number | null = 1;\n",
				headProtocolExpectation:
					"export const DESKTOP_EXPECTED_PROTOCOL = 66;\nexport const DESKTOP_KERNEL_MIN_SHELL: number | null = 2;\n",
			}).changed,
		).toBe(true);

		const depUpgrade = detectDesktopShellChanges({
			changedFiles: ["package.json", "package-lock.json"],
			builderYml,
			basePkg: { version: "0.128.0", devDependencies: { electron: "^44.0.0" } },
			headPkg: { version: "0.129.0", devDependencies: { electron: "^45.0.0" } },
			baseLock: { packages: { "node_modules/electron": { version: "44.0.0" } } },
			headLock: { packages: { "node_modules/electron": { version: "45.0.0" } } },
		});
		expect(depUpgrade.changed).toBe(true);
		expect(depUpgrade.reasons[0]).toMatchObject({ category: "shell-dep" });
	});
});

describe("desktop-shell-release: latest*.yml 路径改写与 electron-updater 真实解析", () => {
	const require = createRequire(import.meta.url);
	const { GitHubProvider } = require("electron-updater/out/providers/GitHubProvider") as any;
	const { GenericProvider } = require("electron-updater/out/providers/GenericProvider") as any;
	const { parseUpdateInfo } = require("electron-updater/out/providers/Provider") as any;

	const winYml = [
		"version: 0.128.0",
		"files:",
		"  - url: keel-0.128.0-setup.exe",
		"    sha512: winhash==",
		"    size: 80000000",
		"path: keel-0.128.0-setup.exe",
		"sha512: winhash==",
		"releaseDate: '2026-12-01T00:00:00.000Z'",
	].join("\n");

	const macYml = [
		"version: 0.128.0",
		"files:",
		"  - url: keel-0.128.0-arm64-mac.zip",
		"    sha512: machash==",
		"    size: 90000000",
		"path: keel-0.128.0-arm64-mac.zip",
		"sha512: machash==",
	].join("\n");

	it("desktop-latest（absolute 模式）在真实 GenericProvider 下准确解析到原版本 tag 及 blockmap", () => {
		const rewritten = rewriteFeedYmlUrls(winYml, {
			mode: "absolute",
			tag: "v0.128.0",
			repo: "xing-shuyin/keel",
			releaseNotes: "### Fixed\n- shell fix",
		});
		const provider = new GenericProvider(
			{ provider: "generic", url: `https://github.com/xing-shuyin/keel/releases/download/${DESKTOP_CHANNEL_TAG}` },
			{},
			{ isUseMultipleRangeRequest: false, platform: "win32" },
		);
		const info = parseUpdateInfo(rewritten, "latest.yml", "https://github.com/...");
		expect(info.version).toBe("0.128.0");
		expect(info.releaseNotes).toContain("shell fix");
		const resolved = provider.resolveFiles(info);
		expect(resolved[0].url.href).toBe(
			"https://github.com/xing-shuyin/keel/releases/download/v0.128.0/keel-0.128.0-setup.exe",
		);
		const blockmaps = provider.getBlockMapFiles(resolved[0].url, "0.127.0", "0.128.0");
		expect(blockmaps[1].href).toBe(
			"https://github.com/xing-shuyin/keel/releases/download/v0.128.0/keel-0.128.0-setup.exe.blockmap",
		);
	});

	it("旧壳兼容回填（relative-parent 模式）在真实 GitHubProvider 下归一化到原桌面版本 tag", () => {
		const rewritten = rewriteFeedYmlUrls(winYml, {
			mode: "relative-parent",
			tag: "v0.128.0",
		});
		const provider = new GitHubProvider(
			{ provider: "github", owner: "xing-shuyin", repo: "pi-web-ui" },
			{},
			{ isUseMultipleRangeRequest: false, platform: "win32" },
		);
		const info = parseUpdateInfo(rewritten, "latest.yml", "https://github.com/...");
		info.tag = "v0.129.0";
		expect(info.version).toBe("0.128.0");
		const resolved = provider.resolveFiles(info);
		expect(resolved[0].url.href).toBe(
			"https://github.com/xing-shuyin/pi-web-ui/releases/download/v0.128.0/keel-0.128.0-setup.exe",
		);
	});

	it("macOS 改写（absolute 模式）可被 parseLatestMacYml 正确选中架构并保持幂等", () => {
		const first = rewriteFeedYmlUrls(macYml, { mode: "absolute", tag: "v0.128.0", repo: "xing-shuyin/keel" });
		const second = rewriteFeedYmlUrls(first, { mode: "absolute", tag: "v0.128.0", repo: "xing-shuyin/keel" });
		expect(second).toBe(first);
		const parsed = parseLatestMacYml(first, "arm64");
		expect(parsed.version).toBe("0.128.0");
		expect(parsed.file.url).toBe(
			"https://github.com/xing-shuyin/keel/releases/download/v0.128.0/keel-0.128.0-arm64-mac.zip",
		);
		expect(extractAssetFilename("../v0.128.0/keel-0.128.0-setup.exe")).toBe("keel-0.128.0-setup.exe");
	});
});

describe("desktop-release 配置与工作流接线守卫", () => {
	it("desktop/electron-builder.yml 使用独立的 desktop-latest generic 更新源", () => {
		expect(builderYml).toContain("provider: generic");
		expect(builderYml).toContain(`releases/download/${DESKTOP_CHANNEL_TAG}`);
	});

	it(".github/workflows/desktop-release.yml 按壳改动门控三平台构建并维护双通道同步", () => {
		expect(workflowYml).toContain("scripts/check-desktop-changed.mjs");
		expect(workflowYml).toContain("if: needs.detect.outputs.should_build == 'true'");
		expect(workflowYml).toContain("publish-desktop-channel:");
		expect(workflowYml).toContain("carry-forward-desktop:");
		expect(workflowYml).toContain("scripts/sync-desktop-channel.mjs publish");
		expect(workflowYml).toContain("scripts/sync-desktop-channel.mjs carry-forward");
	});
});
