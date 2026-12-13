import { test as base, type Page } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_COMPOSER_COMPLETE_PROMPT } from "../../server/core/runtime/composer-complete-settings.js";
import { startMockLlmServer } from "../lib/mock-llm.mjs";
import { freePort, portUp } from "../lib/port-utils.mjs";
import { killTree } from "../lib/process-cleanup.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVER_ENTRY = join(REPO_ROOT, "dist", "server", "index.js");
const WEB_ENTRY = join(REPO_ROOT, "web", "dist", "index.html");

async function pickFreePort() {
	for (let i = 0; i < 40; i++) {
		const port = 8900 + Math.floor(Math.random() * 900);
		if (!(await portUp(port, "127.0.0.1", 150))) return port;
	}
	throw new Error("No free port >= 8900 found");
}

/**
 * 输入框「幽灵补全」（`web/src/features/composer/use-composer-complete.ts`，450ms 防抖）
 * 也会打同一个 `/chat/completions`。它的 system 提示词来自
 * `server/core/runtime/composer-complete-settings.ts` 的 `DEFAULT_COMPOSER_COMPLETE_PROMPT`。
 *
 * 为什么 fixture 要在意它：mock LLM 的队列是 FIFO + `match` 命中即消费，补全请求若先到
 * （首屏慢时 `expect(sendBtn).toBeEnabled()` 会等过 450ms），就会把为真实对话准备的条目吃掉，
 * 真实对话于是拿到兜底文案「Mock LLM default reply.」——与流式/会话行断言无关的假失败。
 * 兜底：给补全请求在队首放一条 sticky 的空回复，它只会命中补全请求，真实对话条目一律不被它消费。
 */
// 直接取默认提示词的首行：文案一改这里自动跟上（单行，能命中 mock 里的 JSON 序列化文本）。
const COMPOSER_COMPLETE_PROMPT_MARKER = DEFAULT_COMPOSER_COMPLETE_PROMPT.split("\n")[0]!;

export type KeelFixture = {
	authToken: string | undefined;
	initGit: boolean;
	appUrl: string;
	workDir: string;
	mockLlm: Awaited<ReturnType<typeof startMockLlmServer>>;
};

export const test = base.extend<KeelFixture>({
	authToken: [undefined, { option: true }],
	initGit: [false, { option: true }],

	// oxlint-disable-next-line no-empty-pattern
	mockLlm: async ({}, use) => {
		const mock = await startMockLlmServer();
		// 队首 sticky 条目：只命中输入框补全请求，永不消费、永不离开队列（见上方常量注释）。
		mock.enqueue({ match: COMPOSER_COMPLETE_PROMPT_MARKER, sticky: true, text: "" });
		try {
			await use(mock);
		} finally {
			await mock.close();
		}
	},

	workDir: async ({ initGit }, use) => {
		const dir = mkdtempSync(join(tmpdir(), "keel-pw-work-"));
		writeFileSync(join(dir, "README.md"), "# Playwright E2E Workspace\n\nMock LLM test.\n", "utf8");
		writeFileSync(join(dir, "hello.ts"), 'export const greeting = "keel";\n', "utf8");
		if (initGit) {
			execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "e2e@example.com"], { cwd: dir, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "E2E"], { cwd: dir, stdio: "ignore" });
			execFileSync("git", ["add", "README.md", "hello.ts"], { cwd: dir, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
		}
		try {
			await use(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},

	appUrl: async ({ authToken, mockLlm, workDir }, use) => {
		if (!existsSync(SERVER_ENTRY) || !existsSync(WEB_ENTRY)) {
			throw new Error("缺少构建产物 dist/server/index.js 或 web/dist/index.html —— 先跑 npm run build");
		}
		const port = await pickFreePort();
		const baseUrl = `http://127.0.0.1:${port}`;
		const rootDir = mkdtempSync(join(tmpdir(), "keel-pw-state-"));
		const dataDir = join(rootDir, "data");
		const agentDir = join(rootDir, "agent");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ mock: { type: "api_key", key: "mock-key" } }));
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					mock: {
						api: "openai-completions",
						baseUrl: mockLlm.baseUrl,
						apiKey: "mock-key",
						models: [{ id: "mock-gpt", name: "Mock GPT" }],
					},
				},
			}),
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-gpt" }),
		);

		const logFd = openSync(join(dataDir, "server.log"), "a");
		const server = spawn(process.execPath, [SERVER_ENTRY, "--cwd", workDir], {
			cwd: REPO_ROOT,
			env: {
				...process.env,
				KEEL_HOST: "127.0.0.1",
				KEEL_PORT: String(port),
				KEEL_DATA_DIR: dataDir,
				PI_CODING_AGENT_DIR: agentDir,
				KEEL_PLUGIN_CATALOG_URL: "off",
				KEEL_SDK: "bundled",
				KEEL_LOCALE: "zh",
				...(authToken ? { KEEL_TOKEN: authToken } : {}),
			},
			stdio: ["ignore", logFd, logFd],
			windowsHide: true,
		});

		let healthy = false;
		for (let i = 0; i < 100; i++) {
			try {
				const res = await fetch(`${baseUrl}/api/health`);
				if (res.ok) {
					healthy = true;
					break;
				}
			} catch {}
			await sleep(200);
		}
		if (!healthy) {
			if (server.pid) killTree(server.pid);
			freePort(port);
			throw new Error(`Server failed to start on ${baseUrl}`);
		}

		try {
			await use(baseUrl);
		} finally {
			if (server.pid) killTree(server.pid);
			freePort(port);
			rmSync(rootDir, { recursive: true, force: true });
		}
	},
});

/**
 * 只保留真实对话的请求（滤掉输入框补全这类同一端点的旁路请求）。
 * 需要断言「发了几轮」时用它，别用 `mockLlm.requests.length`——补全请求会随首屏快慢时有时无。
 */
export function chatRequests(mock: { requests: unknown[] }): unknown[] {
	return mock.requests.filter((body) => {
		const messages = (body as { messages?: unknown })?.messages;
		if (!Array.isArray(messages)) return true;
		const blob = JSON.stringify(messages);
		return !blob.includes(COMPOSER_COMPLETE_PROMPT_MARKER);
	});
}

export async function openBarItem(page: Page, id: string): Promise<boolean> {
	const direct = page.locator(`[data-bar-item="${id}"]:visible`).first();
	if (await direct.count()) {
		await direct.click();
		return true;
	}
	const more = page.locator(".plugin-topbar-more > button").first();
	if (!(await more.count())) return false;
	await more.click();
	const inMenu = page.locator(`.plugin-topbar-menu [data-bar-item="${id}"]:visible`).first();
	try {
		await inMenu.waitFor({ state: "visible", timeout: 2_000 });
		await inMenu.click();
		return true;
	} catch {
		await page.keyboard.press("Escape");
		return false;
	}
}

export { expect } from "@playwright/test";
