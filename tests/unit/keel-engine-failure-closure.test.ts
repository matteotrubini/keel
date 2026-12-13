/**
 * 不变量 5「失败闭合」的负向守卫：缺服务 / 缺后端必须抛具名错误，不许裸 `Error` 或静默降级。
 *
 * 关键区别：`execBackend` 这类载体的缺失是 `MissingBackendError`（引擎没有执行力，宿主该提示换后端），
 * 其他服务缺失是 `MissingServiceError`（装配契约被破坏）。宿主按 `code` / `instanceof` 分流。
 */
import { describe, expect, it } from "vitest";
import { MissingBackendError, MissingServiceError, PluginHost, type PluginDef } from "../../keel-engine/src/index.js";

const provider = (id: string, provides: string[]): PluginDef => ({
	id,
	provides,
	apply: (ctx) => {
		for (const key of provides) ctx.provide(key, {} as never);
	},
});

const consumer = (id: string, requires: string[]): PluginDef => ({
	id,
	requires,
	apply: () => {},
});

describe("keel-engine invariant 5: failure closure", () => {
	it("fails fast with MissingBackendError when no plugin provides the execution backend", async () => {
		const host = new PluginHost([provider("tools", ["tools"]), consumer("shell-tool", ["tools", "execBackend"])]);
		const error = await host.start().catch((e: unknown) => e);

		expect(error).toBeInstanceOf(MissingBackendError);
		expect(error).toBeInstanceOf(MissingServiceError);
		expect((error as MissingBackendError).code).toBe("missing_backend");
		expect((error as MissingBackendError).backend).toBe("execBackend");
		expect((error as MissingBackendError).pluginId).toBe("shell-tool");
		expect((error as MissingBackendError).message).toContain("execBackend");
	});

	it("keeps non-backend service gaps as plain MissingServiceError", async () => {
		const host = new PluginHost([consumer("fs-tools", ["transport"])]);
		const error = await host.start().catch((e: unknown) => e);

		expect(error).toBeInstanceOf(MissingServiceError);
		expect(error).not.toBeInstanceOf(MissingBackendError);
		expect((error as MissingServiceError).code).toBe("missing_service");
		expect((error as MissingServiceError).service).toBe("transport");
	});

	it("names the scope when a runtime lookup misses (backend specialization applies there too)", async () => {
		const host = new PluginHost([provider("tools", ["tools"])]);
		await host.start();
		expect(() => host.get("tools")).not.toThrow();
		let caught: unknown;
		try {
			host.get("execBackend");
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(MissingBackendError);
		expect((caught as MissingBackendError).scopeId).toBe("root");
		await host.dispose();
	});

	it("reports a plugin that declares provides but never calls ctx.provide()", async () => {
		const broken: PluginDef = { id: "broken", provides: ["tools"], apply: () => {} };
		const host = new PluginHost([broken]);
		const error = await host.start().catch((e: unknown) => e);

		expect(error).toBeInstanceOf(MissingServiceError);
		expect((error as MissingServiceError).service).toBe("tools");
		expect((error as MissingServiceError).message).toContain("never ctx.provide()");
	});
});
