import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FiAlertTriangle, FiCheck, FiRefreshCw } from "react-icons/fi";
import { ENGINE_CATALOG } from "../../../server/core/runtime/engine-catalog";
import { requestJson } from "../api-client";
import { useT } from "../i18n";
import { EngineGlyph } from "../features/sidebar/components/RowWidgets";
import { Modal } from "./Modal";
import "../import-conversations.css";

// 单源：可导入引擎清单住在服务端（`server/conversation-import/types.ts`），UI 不再各抄一份。
import { IMPORT_ENGINES, type ImportEngineId } from "../../../server/conversation-import/types.js";

const IMPORT_ENGINE_IDS: readonly ImportEngineId[] = IMPORT_ENGINES;

type ImportStatus = "new" | "behind" | "same";

interface ImportCandidate {
	engine: ImportEngineId;
	externalId: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	messageCount?: number;
	preview: string;
	status: ImportStatus;
	importedId?: string;
}

interface EngineInfo {
	engine: ImportEngineId;
	available: boolean;
}

interface ScanResponse {
	engine: ImportEngineId;
	available: boolean;
	candidates: ImportCandidate[];
	warning?: string;
}

interface ApplyResponse {
	engine: ImportEngineId;
	applied: { externalId: string; id: string; cwd: string; status: ImportStatus; messages: number }[];
	failed: { externalId: string; error: string }[];
}

export interface ImportConversationsModalProps {
	/** 当前项目目录：默认只看这个项目的对话。 */
	cwd: string;
	/** 当前活动引擎：打开面板时优先选中它。 */
	preferredEngine?: string;
	onClose: () => void;
	/** 导入完成后通知侧栏重新拉历史。 */
	onImported: (cwd: string) => void;
	/** 项目路径 → 显示名（左栏已有的 shorten 口径）。 */
	projectName?: (path: string) => string;
}

function shortPath(path: string): string {
	const home = /^\/(?:Users|home)\/[^/]+/.exec(path);
	if (home) return `~${path.slice(home[0].length)}`;
	return path;
}

function formatTime(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "";
	const date = new Date(ms);
	if (Number.isNaN(date.getTime())) return "";
	const now = Date.now();
	const sameYear = date.getFullYear() === new Date(now).getFullYear();
	return date.toLocaleString(undefined, {
		...(sameYear ? {} : { year: "numeric" }),
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

/**
 * 导入其他引擎的对话（issue #1053 的通用化）。
 *
 * 服务端负责扫描/解析/落盘（`server/conversation-import/`），这里只做选择与反馈：
 * 选中引擎 → 扫描候选 → 勾选 → 导入 → 让左栏按既有 `list_sessions` 路径刷新列表。
 */
export function ImportConversationsModal({
	cwd,
	preferredEngine,
	onClose,
	onImported,
	projectName,
}: ImportConversationsModalProps) {
	const t = useT();
	const [engines, setEngines] = useState<EngineInfo[] | null>(null);
	const [engine, setEngine] = useState<ImportEngineId | null>(null);
	const [scope, setScope] = useState<"project" | "all">("project");
	const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
	const [scanning, setScanning] = useState(false);
	const [scanError, setScanError] = useState("");
	const [scanWarning, setScanWarning] = useState("");
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [importing, setImporting] = useState(false);
	const [result, setResult] = useState<{ added: number; overwritten: number; failed: number } | null>(null);
	const [actionError, setActionError] = useState("");
	const [pasteText, setPasteText] = useState("");
	const [pasting, setPasting] = useState(false);
	const requestSeq = useRef(0);

	const engineLabel = useCallback((id: ImportEngineId): string => {
		return ENGINE_CATALOG[id as keyof typeof ENGINE_CATALOG]?.name ?? id.toUpperCase();
	}, []);

	useEffect(() => {
		let alive = true;
		requestJson<{ engines: EngineInfo[] }>("/api/conversation-import/engines", {
			signal: AbortSignal.timeout(15_000),
			errorFor: (failure) => new Error(failure.serverError || failure.error || failure.code),
		})
			.then((data) => {
				if (!alive) return;
				const list = IMPORT_ENGINE_IDS.map((id) => ({
					engine: id,
					available: data.engines?.find((item) => item.engine === id)?.available === true,
				}));
				setEngines(list);
				const preferred = IMPORT_ENGINE_IDS.find(
					(id) => id === preferredEngine && list.find((e) => e.engine === id)?.available,
				);
				const firstAvailable = list.find((item) => item.available);
				setEngine(preferred ?? firstAvailable?.engine ?? IMPORT_ENGINE_IDS[0]);
			})
			.catch((error: unknown) => {
				if (!alive) return;
				setEngines(IMPORT_ENGINE_IDS.map((id) => ({ engine: id, available: false })));
				setEngine(IMPORT_ENGINE_IDS[0]);
				setScanError(
					t("conversationImport.engineLoadFailed", { error: error instanceof Error ? error.message : String(error) }),
				);
			});
		return () => {
			alive = false;
		};
	}, [preferredEngine, t]);

	const available = useMemo(
		() => engines?.find((item) => item.engine === engine)?.available === true,
		[engines, engine],
	);

	const scan = useCallback(async () => {
		if (!engine) return;
		const seq = ++requestSeq.current;
		setScanning(true);
		setScanError("");
		setScanWarning("");
		setActionError("");
		try {
			const query = new URLSearchParams({ engine });
			if (scope === "project" && cwd) query.set("cwd", cwd);
			const data = await requestJson<ScanResponse>(`/api/conversation-import/scan?${query.toString()}`, {
				signal: AbortSignal.timeout(60_000),
				errorFor: (failure) => new Error(failure.serverError || failure.error || failure.code),
			});
			if (seq !== requestSeq.current) return;
			setCandidates(Array.isArray(data.candidates) ? data.candidates : []);
			if (data.warning) setScanWarning(data.warning);
			setSelected((prev) => {
				const usable = new Set(
					(data.candidates ?? []).filter((item) => item.status !== "same").map((item) => item.externalId),
				);
				const next = new Set<string>();
				for (const id of prev) if (usable.has(id)) next.add(id);
				return next;
			});
		} catch (error) {
			if (seq !== requestSeq.current) return;
			setCandidates([]);
			setScanError(
				t("conversationImport.scanFailed", { error: error instanceof Error ? error.message : String(error) }),
			);
		} finally {
			if (seq === requestSeq.current) setScanning(false);
		}
	}, [cwd, engine, scope, t]);

	useEffect(() => {
		if (!engine || !available) return;
		void scan();
	}, [available, engine, scan]);

	const importable = useMemo(() => candidates.filter((item) => item.status !== "same"), [candidates]);
	const allSelected = importable.length > 0 && importable.every((item) => selected.has(item.externalId));

	const toggle = useCallback((externalId: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(externalId)) next.delete(externalId);
			else next.add(externalId);
			return next;
		});
	}, []);

	const runImport = useCallback(async () => {
		if (!engine || selected.size === 0 || importing) return;
		setImporting(true);
		setActionError("");
		setResult(null);
		try {
			const data = await requestJson<ApplyResponse>("/api/conversation-import/apply", {
				method: "POST",
				body: { engine, ids: Array.from(selected) },
				signal: AbortSignal.timeout(180_000),
				errorFor: (failure) => new Error(failure.serverError || failure.error || failure.code),
			});
			const applied = data.applied?.filter((item) => item.status !== "same") ?? [];
			// behind = 引擎侧更新更晚，这次是**覆盖**；new = 新增。两者分开报，用户才知道动了什么。
			setResult({
				added: applied.filter((item) => item.status === "new").length,
				overwritten: applied.filter((item) => item.status === "behind").length,
				failed: data.failed?.length ?? 0,
			});
			const targetCwd = applied[0]?.cwd ?? cwd;
			if (applied.length > 0) onImported(targetCwd);
			setSelected(new Set());
			await scan();
		} catch (error) {
			setActionError(
				t("conversationImport.importFailed", { error: error instanceof Error ? error.message : String(error) }),
			);
		} finally {
			setImporting(false);
		}
	}, [cwd, engine, importing, onImported, scan, selected, t]);

	const runNeutralImport = useCallback(async () => {
		if (!pasteText.trim() || pasting) return;
		setPasting(true);
		setActionError("");
		setResult(null);
		try {
			const data = await requestJson<{ id: string; title: string; messages: number }>(
				"/api/conversation-import/neutral",
				{
					method: "POST",
					body: { engine: engine ?? "keel", cwd, text: pasteText },
					signal: AbortSignal.timeout(60_000),
					errorFor: (failure) => new Error(failure.serverError || failure.error || failure.code),
				},
			);
			setResult({ added: 1, overwritten: 0, failed: 0 });
			setPasteText("");
			onImported(cwd);
			void data;
		} catch (error) {
			setActionError(
				t("conversationImport.importFailed", { error: error instanceof Error ? error.message : String(error) }),
			);
		} finally {
			setPasting(false);
		}
	}, [cwd, engine, onImported, pasteText, pasting, t]);

	const statusLabel = (status: ImportStatus): string =>
		status === "behind"
			? t("conversationImport.statusBehind")
			: status === "same"
				? t("conversationImport.statusSame")
				: t("conversationImport.statusNew");

	return (
		<Modal
			onClose={onClose}
			title={t("conversationImport.title")}
			icon={<FiRefreshCw aria-hidden />}
			className="import-conv-modal"
			ariaLabel={t("conversationImport.title")}
		>
			<div className="import-conv">
				<p className="import-conv-sub">
					{t("conversationImport.subtitle")} <span className="import-conv-hint">{t("conversationImport.hint")}</span>
				</p>
				<div className="import-conv-engines" role="tablist" aria-label={t("conversationImport.title")}>
					{IMPORT_ENGINE_IDS.map((id) => {
						const info = engines?.find((item) => item.engine === id);
						const isAvailable = info?.available === true;
						return (
							<button
								key={id}
								type="button"
								role="tab"
								aria-selected={engine === id}
								className={`import-conv-engine${engine === id ? " active" : ""}${isAvailable ? "" : " unavailable"}`}
								title={isAvailable ? engineLabel(id) : t("conversationImport.unavailable", { engine: engineLabel(id) })}
								onClick={() => {
									setEngine(id);
									setCandidates([]);
									setSelected(new Set());
									setResult(null);
									setScanError("");
									setScanWarning("");
								}}
							>
								<EngineGlyph engine={id} />
								<span>{engineLabel(id)}</span>
							</button>
						);
					})}
				</div>
				<div className="import-conv-toolbar">
					<div className="import-conv-scope" role="group">
						<button
							type="button"
							className={scope === "project" ? "active" : ""}
							onClick={() => setScope("project")}
							disabled={!cwd}
						>
							{t("conversationImport.scopeProject")}
						</button>
						<button type="button" className={scope === "all" ? "active" : ""} onClick={() => setScope("all")}>
							{t("conversationImport.scopeAll")}
						</button>
					</div>
					<div className="import-conv-toolbar-right">
						<button
							type="button"
							className="import-conv-ghost"
							onClick={() => {
								setSelected(allSelected ? new Set() : new Set(importable.map((item) => item.externalId)));
							}}
							disabled={importable.length === 0}
						>
							{allSelected ? t("conversationImport.clearSelection") : t("conversationImport.selectAll")}
						</button>
						<button
							type="button"
							className="import-conv-ghost"
							onClick={() => void scan()}
							disabled={!available || scanning}
						>
							<FiRefreshCw className={scanning ? "spin" : ""} aria-hidden />
						</button>
					</div>
				</div>

				<div className="import-conv-list">
					{engines === null || scanning ? (
						<p className="import-conv-placeholder">{t("conversationImport.scanning")}</p>
					) : !available ? (
						<p className="import-conv-placeholder">
							{t("conversationImport.unavailable", { engine: engine ? engineLabel(engine) : "" })}
							<br />
							<span className="import-conv-hint">{t("conversationImport.unavailableHint")}</span>
						</p>
					) : scanError ? (
						<p className="import-conv-placeholder error">{scanError}</p>
					) : candidates.length === 0 ? (
						<p className="import-conv-placeholder">
							{t("conversationImport.empty")}
							{scanWarning ? (
								<>
									<br />
									<span className="import-conv-hint">{scanWarning}</span>
								</>
							) : null}
						</p>
					) : (
						candidates.map((item) => {
							const checked = selected.has(item.externalId);
							const disabled = item.status === "same";
							const project = projectName ? projectName(item.cwd) : shortPath(item.cwd);
							const otherProject = scope === "all" && Boolean(cwd) && item.cwd !== cwd;
							return (
								<label
									key={item.externalId}
									className={`import-conv-row${checked ? " checked" : ""}${disabled ? " disabled" : ""}`}
								>
									<input
										type="checkbox"
										checked={checked}
										disabled={disabled}
										onChange={() => toggle(item.externalId)}
									/>
									<span className="import-conv-row-main">
										<span className="import-conv-row-title">{item.title || item.externalId}</span>
										{item.preview ? <span className="import-conv-row-preview">{item.preview}</span> : null}
										<span className="import-conv-row-meta">
											<span className="import-conv-project">
												{otherProject ? `${t("conversationImport.otherProject")} · ${project}` : project}
											</span>
											<span>{formatTime(item.updatedAt)}</span>
											{item.messageCount ? (
												<span>{t("conversationImport.messageCount", { count: item.messageCount })}</span>
											) : null}
										</span>
									</span>
									<span className={`import-conv-status ${item.status}`}>
										{item.status === "same" ? <FiCheck aria-hidden /> : null}
										{statusLabel(item.status)}
									</span>
								</label>
							);
						})
					)}
				</div>

				<div className="import-conv-neutral">
					<label className="import-conv-ghost import-conv-file">
						{t("conversationImport.pickFile")}
						<input
							type="file"
							accept=".md,.markdown,.jsonl,.json,text/markdown,text/plain"
							style={{ display: "none" }}
							onChange={(event) => {
								const file = event.target.files?.[0];
								event.target.value = "";
								if (!file) return;
								void file
									.text()
									.then((text) => setPasteText(text))
									.catch((error: unknown) => {
										setActionError(
											t("conversationImport.importFailed", {
												error: error instanceof Error ? error.message : String(error),
											}),
										);
									});
							}}
						/>
					</label>
					<textarea
						className="import-conv-neutral-text"
						placeholder={t("conversationImport.pastePlaceholder")}
						value={pasteText}
						onChange={(event) => setPasteText(event.target.value)}
						rows={3}
						spellCheck={false}
					/>
					<button
						type="button"
						className="import-conv-ghost"
						onClick={() => void runNeutralImport()}
						disabled={pasting || !pasteText.trim()}
					>
						{pasting ? t("conversationImport.pasting") : t("conversationImport.pasteImport")}
					</button>
				</div>

				{(actionError || result) && (
					<div className="import-conv-feedback">
						{actionError ? (
							<span className="error">
								<FiAlertTriangle aria-hidden /> {actionError}
							</span>
						) : null}
						{result ? (
							<span>
								{t("conversationImport.imported", { count: result.added })}
								{result.overwritten > 0
									? ` · ${t("conversationImport.overwritten", { count: result.overwritten })}`
									: ""}
								{result.failed > 0 ? ` · ${t("conversationImport.failedCount", { count: result.failed })}` : ""}
								{result.added + result.overwritten > 0 ? ` · ${t("conversationImport.refreshHint")}` : ""}
							</span>
						) : null}
					</div>
				)}

				<div className="import-conv-footer">
					<span className="import-conv-count">{t("conversationImport.selected", { count: selected.size })}</span>
					<div className="import-conv-footer-actions">
						<button type="button" className="import-conv-ghost" onClick={onClose}>
							{t("conversationImport.cancel")}
						</button>
						<button
							type="button"
							className="import-conv-primary"
							onClick={() => void runImport()}
							disabled={importing || selected.size === 0}
						>
							{importing ? t("conversationImport.importing") : t("conversationImport.import", { count: selected.size })}
						</button>
					</div>
				</div>
			</div>
		</Modal>
	);
}
