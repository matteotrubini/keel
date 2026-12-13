/**
 * 远程 SSH 载体的**真机验收**（手工步骤，不进 CI）。
 *
 * 为什么要有它：`keel-ssh-backend.test.ts` 只验协议面与边界语义（假 transport），从没连过真主机。
 * 载体是唯一能读写工作区之外数据的通道，所以发布前必须有一次真连接把四个入口跑一遍。
 *
 * 用法（任一凭据方式）：
 *   KEEL_SSH_URI="ssh://deploy@example.com:22/srv/app" KEEL_SSH_KEY=~/.ssh/id_ed25519 \
 *     npm run verify:remote-ssh
 *   KEEL_SSH_URI=... KEEL_SSH_PASSWORD=... npm run verify:remote-ssh   # 仅限一次性环境
 *
 * 退出码：0 = 全部通过，1 = 有失败项，2 = 缺环境变量（跳过，不算失败）。
 * 边界：只写一个 `.keel-verify-*.txt` 临时文件并立刻删掉；不碰仓库里的任何远端文件。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homedir } from "node:os";
import { parseRemoteWorkspaceUri } from "../server/core/runtime/remote-workspace.js";
import { RemoteSshService } from "../server/remote-ssh-service.js";
import { createRemoteSshBackend } from "../server/keel-engine/keel-ssh-backend.js";
import { PathOutsideRootsError } from "../keel-engine/src/index.js";

const uri = (process.env.KEEL_SSH_URI ?? "").trim();
const keyPath = (process.env.KEEL_SSH_KEY ?? "").trim();
const password = (process.env.KEEL_SSH_PASSWORD ?? "").trim();

if (!uri || (!keyPath && !password)) {
	console.log("SKIPPED: set KEEL_SSH_URI and one of KEEL_SSH_KEY / KEEL_SSH_PASSWORD.");
	console.log(
		'  e.g. KEEL_SSH_URI="ssh://deploy@host:22/srv/app" KEEL_SSH_KEY=~/.ssh/id_ed25519 npm run verify:remote-ssh',
	);
	process.exit(2);
}

const parsed = parseRemoteWorkspaceUri(uri);
if (!parsed) {
	console.error(`Invalid KEEL_SSH_URI (expect ssh://user@host[:port]/path): ${uri}`);
	process.exit(1);
}

const expand = (p) => (p.startsWith("~") ? join(homedir(), p.slice(1)) : p);
const auth = password ? { type: "password", password } : { type: "key", privateKeyPath: expand(keyPath) };
const params = { host: parsed.host, port: parsed.port, username: parsed.username, auth };

const results = [];
const check = async (name, fn) => {
	try {
		const detail = await fn();
		results.push({ name, ok: true, detail: detail ?? "" });
	} catch (error) {
		results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
	}
};
const expectThrow = async (fn, what) => {
	try {
		await fn();
	} catch (error) {
		if (error instanceof PathOutsideRootsError) return "refused as expected";
		throw new Error(`${what}: threw ${error?.constructor?.name ?? typeof error} instead of PathOutsideRootsError`);
	}
	throw new Error(`${what}: NOT refused (escaped the workspace!)`);
};

const dataDir = mkdtempSync(join(tmpdir(), "keel-verify-ssh-"));
const service = new RemoteSshService(dataDir);

try {
	const probed = await service.probe(params);
	if (!probed.ok) {
		if (!probed.hostTrust) throw new Error(probed.error ?? "probe failed");
		// 首次连接：先把指纹打出来（人工确认这一步就是验收的一部分），再信任它。
		console.log(`Host key not trusted yet: ${probed.hostTrust.fingerprint}`);
		const trusted = await service.trustHostKey({
			host: parsed.host,
			port: parsed.port,
			fingerprint: probed.hostTrust.fingerprint,
		});
		if (!trusted.ok) throw new Error(trusted.error ?? "host key trust failed");
		const retry = await service.probe(params);
		if (!retry.ok) throw new Error(retry.error ?? "probe failed after trusting host key");
		console.log(`Connected: ${probed.ok ? "" : "after trust "}${parsed.username}@${parsed.host}:${parsed.port}`);
	}

	const backend = createRemoteSshBackend({ uri, root: parsed.remotePath, transport: service });
	const remoteFile = ".keel-verify-" + Date.now() + ".txt";
	const payload = "keel remote backend check " + new Date().toISOString();

	await check("kind/cwd", () => {
		if (backend.kind !== "ssh") throw new Error(`kind=${backend.kind}`);
		if (backend.cwd !== parsed.remotePath) throw new Error(`cwd=${backend.cwd}`);
		return `${backend.kind} @ ${backend.cwd}`;
	});
	await check("listDir(root)", async () => `${(await backend.listDir()).length} entries`);
	await check("write→read roundtrip", async () => {
		await backend.writeFile(remoteFile, payload);
		const back = await backend.readFile(remoteFile);
		if (back !== payload) throw new Error("content mismatch after roundtrip");
		return `${remoteFile} (${payload.length}B)`;
	});
	await check("exec(pwd) in root", async () => {
		const res = await backend.exec("pwd");
		if (res.exitCode !== 0) throw new Error(`exit ${res.exitCode}: ${res.stderr.trim()}`);
		const out = res.stdout.trim().replace(/\/+$/, "");
		if (out !== parsed.remotePath.replace(/\/+$/, "")) throw new Error(`pwd=${out} != root=${parsed.remotePath}`);
		return out;
	});
	await check("exec cwd outside root refused", () => expectThrow(() => backend.exec("ls", { cwd: "/" }), "exec cwd=/"));
	await check("read ../ refused", () => expectThrow(() => backend.readFile("../../etc/passwd"), "read escape"));
	await check("write /etc refused", () =>
		expectThrow(() => backend.writeFile("/etc/keel-verify-should-fail", "x"), "write escape"),
	);
	await check("cleanup", async () => {
		const res = await backend.exec(`rm -f ${remoteFile}`);
		if (res.exitCode !== 0) throw new Error(`rm exit ${res.exitCode}: ${res.stderr.trim()}`);
		return "temp file removed";
	});
} catch (error) {
	results.push({ name: "connection", ok: false, detail: error instanceof Error ? error.message : String(error) });
} finally {
	rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((row) => !row.ok);
for (const row of results) console.log(`${row.ok ? "✓" : "✗"} ${row.name}${row.detail ? ` — ${row.detail}` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
	console.error("\nRemote SSH verification FAILED");
	process.exit(1);
}
console.log("Remote SSH verification passed");
process.exit(0);
