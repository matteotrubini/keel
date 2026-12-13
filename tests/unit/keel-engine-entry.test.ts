/**
 * 装配入口的唯一性守卫（设计稿 §六.7「零特权装配」）。
 *
 * 为什么值得守：`startKeelHost` 是"把计划变成跑起来的 host"那一步。谁都能直接调它，就谁都能
 * 少传一项 —— 少传 `enabled` = 模式开着但首轮不拦；少传 transport = 悄悄换了模型通道。两种都不会
 * 报错。所以入口收成 `startKeelEngine` / `createKeelEngine` 两条，其余引用一律视为分叉。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createKeelEngine, startKeelEngine } from "../../server/keel-engine/keel-engine.js";
import { buildKeelPlan } from "../../server/keel-engine/keel-plan.js";

const read = (p: string) => readFileSync(p, "utf8");
const walk = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
	);

const quiet = {
	planMode: false,
	delegateMode: false,
	slots: { soul: () => "", planMode: () => "", delegateMode: () => "" },
};

const ctx = () => ({
	cwd: process.cwd(),
	hostTools: () => [],
	approvals: { decide: () => ({ allow: true }), cancelAll: () => {} } as never,
	subagents: { callbacks: () => ({}) } as never,
	leases: { claim: () => null } as never,
	session: () => null,
	host: () => null,
	model: () => null,
	sink: () => null,
});

describe("keel assembly entry", () => {
	it("starts an engine from a plan and hands back both", async () => {
		const plan = buildKeelPlan(ctx());
		const { host, plan: samePlan } = await startKeelEngine(plan, quiet);
		try {
			expect(samePlan).toBe(plan);
			expect(host.dump().plugins.length).toBeGreaterThan(0);
			expect(host.get("tools")).toBeTruthy();
		} finally {
			await host.dispose();
		}
	});

	it("builds the plan and the host in one call", async () => {
		const { host } = await createKeelEngine(ctx(), quiet);
		try {
			expect(host.dump().services).toContain("tools");
		} finally {
			await host.dispose();
		}
	});

	it("keeps startKeelHost behind the entry (no second assembly path)", () => {
		const callers = walk("server").filter((file) => {
			if (file === join("server", "keel-engine", "keel-host.ts")) return false;
			if (file === join("server", "keel-engine", "keel-engine.ts")) return false;
			return read(file).includes("startKeelHost");
		});
		expect(callers).toEqual([]);
	});
});
