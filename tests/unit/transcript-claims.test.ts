import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { TranscriptClaims } from "../../server/core/runtime/app/transcript-claims.js";

const FILE = resolve("/sessions/a.jsonl");
const OWNER_A = { clientId: "A", conversationId: "c-a" };
const OWNER_B = { clientId: "B", conversationId: "c-b" };

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

describe("TranscriptClaims · 一份转录一个持有者", () => {
	it("并发 claim 只跑一次 open，后到者等它落定后拿到拒绝", async () => {
		const claims = new TranscriptClaims();
		const gate = deferred<string>();
		let opens = 0;
		const first = claims.claim(FILE, OWNER_A, () => {
			opens += 1;
			return gate.promise;
		});
		const second = claims.claim(FILE, OWNER_B, async () => {
			opens += 1;
			return "b";
		});

		gate.resolve("a");
		await expect(first).resolves.toMatchObject({ ok: true, value: "a", owner: OWNER_A });
		await expect(second).resolves.toEqual({ ok: false, owner: OWNER_A });
		expect(opens).toBe(1);
	});

	it("同一 owner 重复 claim 幂等，不再开一次", async () => {
		const claims = new TranscriptClaims();
		let opens = 0;
		const open = async () => {
			opens += 1;
			return "a";
		};
		await claims.claim(FILE, OWNER_A, open);
		await expect(claims.claim(FILE, OWNER_A, open)).resolves.toMatchObject({ ok: true, value: "a", joined: true });
		expect(opens).toBe(1);
	});

	it("release 之后下一个持有者可以 claim", async () => {
		const claims = new TranscriptClaims();
		await claims.claim(FILE, OWNER_A, async () => "a");
		expect(claims.release(FILE, OWNER_B)).toBe(false);
		expect(claims.release(FILE, OWNER_A)).toBe(true);

		await expect(claims.claim(FILE, OWNER_B, async () => "b")).resolves.toMatchObject({ ok: true, value: "b" });
	});

	it("transfer 原子换持有者，旧 owner 不再能 release", async () => {
		const claims = new TranscriptClaims();
		await claims.claim(FILE, OWNER_A, async () => "a");

		expect(claims.transferOrAdopt(FILE, OWNER_A, OWNER_B, "a")).toBe(true);
		expect(claims.ownerOf(FILE)).toEqual(OWNER_B);
		expect(claims.release(FILE, OWNER_A)).toBe(false);
		expect(claims.release(FILE, OWNER_B)).toBe(true);
	});

	it("open 失败清掉在飞条目，后到者可以重新 claim", async () => {
		const claims = new TranscriptClaims();
		const failed = claims.claim(FILE, OWNER_A, async () => {
			throw new Error("boom");
		});
		await expect(failed).rejects.toThrow("boom");

		await expect(claims.claim(FILE, OWNER_B, async () => "b")).resolves.toMatchObject({ ok: true, value: "b" });
	});

	it("路径键归一：同一文件的不同写法命中同一持有者", async () => {
		const claims = new TranscriptClaims();
		const alias = `${resolve("/sessions")}/./a.jsonl`;
		await claims.claim(FILE, OWNER_A, async () => "a");

		expect(claims.ownerOf(alias)).toEqual(OWNER_A);
		expect(claims.release(alias, OWNER_A)).toBe(true);
	});

	it("releaseConversation / releaseClient 覆盖退役与断连", async () => {
		const claims = new TranscriptClaims();
		const other = resolve("/sessions/b.jsonl");
		await claims.claim(FILE, OWNER_A, async () => "a");
		await claims.claim(other, { clientId: "A", conversationId: "c-a2" }, async () => "a2");

		expect(claims.releaseConversation("c-a")).toBe(true);
		expect(claims.ownerOf(FILE)).toBeUndefined();
		claims.releaseClient("A");
		expect(claims.ownerOf(other)).toBeUndefined();
		expect(claims.size()).toBe(0);
	});

	it("不同 client 即使 conversationId 相同也不串味", async () => {
		const claims = new TranscriptClaims();
		const fileA = resolve("/sessions/client-a.jsonl");
		const fileB = resolve("/sessions/client-b.jsonl");
		await claims.claim(fileA, { clientId: "A", conversationId: "shared" }, async () => "a");
		await claims.claim(fileB, { clientId: "B", conversationId: "shared" }, async () => "b");

		expect(claims.releaseConversation("shared", "A")).toBe(true);
		expect(claims.ownerOf(fileA)).toBeUndefined();
		expect(claims.ownerOf(fileB)).toEqual({ clientId: "B", conversationId: "shared" });
		expect(claims.ownerOfConversation("shared", "B")).toEqual({ clientId: "B", conversationId: "shared" });
	});

	it("TranscriptLease 支持 RAII 释放与原子过户", async () => {
		const claims = new TranscriptClaims();
		const res = await claims.claim(FILE, OWNER_A, async () => "a");
		expect(res.ok).toBe(true);
		if (!res.ok) return;

		const moved = res.lease.transferTo(OWNER_B, "b");
		expect(moved).toBeDefined();
		expect(claims.ownerOf(FILE)).toEqual(OWNER_B);
		expect(res.lease.release()).toBe(false);
		expect(moved?.release()).toBe(true);
		expect(moved?.release()).toBe(false);
		expect(claims.ownerOf(FILE)).toBeUndefined();
	});
});
