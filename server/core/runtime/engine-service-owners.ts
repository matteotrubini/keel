/**
 * 会话 / 项目的**归属描述**（`engine-service.ts` 那份契约里的一簇，搬到这里只为让它回到 600 行以内）。
 *
 * 这两个接口描述的是「谁握着这条对话、谁在跑这个项目」的查询结果，与 `DispatchSession` /
 * `EngineService` 两个主体契约没有耦合。导出面仍从 `engine-service.ts` 原样透出：
 * 使用者照旧 `import ... from "./engine-service.js"`，行为与签名一字未改。
 */

export interface SessionOwnerInfo {
	clientId: string;
	convId: string;
	title: string;
	cwd: string;
	isStreaming: boolean;
	connected: boolean;
}

export interface ProjectRunnerInfo {
	clientId: string;
	title: string;
	sessionFile?: string;
}
