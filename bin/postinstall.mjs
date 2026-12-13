// npm 安装期钩子：① 装桌面服务（Windows）；② 备一份 bash（Windows，没有 Git Bash 时）。
// bash 缺失只告警不失败 —— 装不上时运行期会 fail-closed 报错，绝不悄悄降级到 cmd.exe。
import { ensureDesktopService } from "./desktop-bootstrap.mjs";

await ensureDesktopService({ reason: "install" });

async function ensureBash() {
	if (process.platform !== "win32") return;
	let mod;
	try {
		mod = await import("../dist/server/windows-bash.js");
	} catch {
		return; // 源码仓库 npm i 且未构建：没有 dist，跳过（运行期启动时还会再试一次）。
	}
	const ready = mod.resolveWindowsBash();
	if (ready) {
		console.log(`[bash] using existing shell: ${ready}`);
		return;
	}
	const result = await mod.installWindowsBash();
	if (result.ok) console.log(`[bash] installed: ${result.path}`);
	else console.warn(`[bash] no bash available (${result.reason}); install Git for Windows or set KEEL_SHELL`);
}

try {
	await ensureBash();
} catch (error) {
	console.warn(`[bash] install-time bash setup failed: ${error instanceof Error ? error.message : String(error)}`);
}
