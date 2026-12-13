import { useEffect, useState } from "react";
import { FiCheck, FiChevronDown, FiChevronUp, FiCircle, FiEye, FiPlus, FiRotateCcw, FiTrash2 } from "react-icons/fi";
import { useT } from "../../i18n";
import { quickPhraseDefaults } from "../../quick-phrases";
import { requestJson } from "../../api-client";
import type { UiSettingsState } from "../../types";
import {
	DEFAULT_COMPOSER_COMPLETE_MIN_CHARS,
	DEFAULT_COMPOSER_COMPLETE_PROMPT,
	MAX_COMPOSER_COMPLETE_MIN_CHARS,
	MIN_COMPOSER_COMPLETE_MIN_CHARS,
} from "../../../../server/core/runtime/composer-complete-settings";
import { PromptHistoryTab } from "./PromptHistoryTab";
import { RecapSettings } from "../RecapSettings";

type QuickSettingsSlice = Pick<
	UiSettingsState,
	| "quickPhrases"
	| "quickPhrasesEnabled"
	| "preserveDraftAcrossConversations"
	| "composerCompleteEnabled"
	| "composerCompleteModel"
	| "composerCompleteMinChars"
	| "composerCompleteAutoContinue"
	| "composerCompletePrompt"
	| "composerCompleteReference"
	| "composerCompleteContextScope"
	| "composerCompleteWorkspaceContext"
	| "subagentModels"
>;

/** 设置页「快捷短语与对话入口」Tab。 */
export function QuickTab({
	settings,
	onPatch,
	phCount,
	onRefreshCount,
}: {
	settings: QuickSettingsSlice;
	onPatch: (patch: Partial<QuickSettingsSlice>) => void;
	phCount: number;
	onRefreshCount: () => void;
}) {
	const t = useT();
	const [activeTab, setActiveTab] = useState<"phrases" | "complete" | "history">("phrases");
	const [quickNew, setQuickNew] = useState("");
	const [quickEdit, setQuickEdit] = useState<{ index: number; value: string } | null>(null);
	const [openCompleteField, setOpenCompleteField] = useState<"prompt" | "ref" | null>(null);
	const [editingCompleteField, setEditingCompleteField] = useState<"prompt" | "ref" | null>(null);
	const [promptDraft, setPromptDraft] = useState(settings.composerCompletePrompt || DEFAULT_COMPOSER_COMPLETE_PROMPT);
	const [refDraft, setRefDraft] = useState(settings.composerCompleteReference ?? "");
	const [availableModels, setAvailableModels] = useState<UiSettingsState["subagentModels"] | null>(null);

	useEffect(() => {
		setPromptDraft(settings.composerCompletePrompt || DEFAULT_COMPOSER_COMPLETE_PROMPT);
	}, [settings.composerCompletePrompt]);

	useEffect(() => {
		setRefDraft(settings.composerCompleteReference ?? "");
	}, [settings.composerCompleteReference]);

	useEffect(() => {
		if (settings.subagentModels?.length) return;
		const controller = new AbortController();
		requestJson<{ models?: Array<{ provider: string; id: string; label?: string }> }>("/api/quick-ask/models", {
			signal: controller.signal,
		})
			.then((data) => {
				if (Array.isArray(data.models)) {
					setAvailableModels(
						data.models.map((m) => ({
							provider: m.provider,
							id: m.id,
							label: m.label ?? m.id,
						})),
					);
				}
			})
			.catch(() => {});
		return () => controller.abort();
	}, [settings.subagentModels]);

	const models = availableModels ?? settings.subagentModels ?? [];
	const selectedModel = settings.composerCompleteModel ?? "";
	const hasSelectedInCatalog = !selectedModel || models.some((m) => `${m.provider}/${m.id}` === selectedModel);

	const commitQuickEdit = () => {
		if (!quickEdit) return;
		const v = quickEdit.value.trim();
		const i = quickEdit.index;
		setQuickEdit(null);
		if (!v || v === settings.quickPhrases[i]) return;
		const next = [...settings.quickPhrases];
		next[i] = v;
		onPatch({ quickPhrases: next });
	};

	return (
		<div className="prompt-d-page">
			<div className="prompt-d-top">
				<div className="prompt-d-top-left">
					<h3 className="prompt-d-title">{t("quickPhrasesAndComplete")}</h3>
					<span className="prompt-d-meta">
						{settings.quickPhrases.length} · {phCount}
					</span>
				</div>
			</div>

			<div className="prompt-d-nav">
				<button
					type="button"
					className={`prompt-d-nav-btn${activeTab === "phrases" ? " active" : ""}`}
					onClick={() => setActiveTab("phrases")}
				>
					{t("quickPhrases")}
				</button>
				<button
					type="button"
					className={`prompt-d-nav-btn${activeTab === "complete" ? " active" : ""}`}
					onClick={() => setActiveTab("complete")}
				>
					{t("composerCompleteTitle")}
				</button>
				<button
					type="button"
					className={`prompt-d-nav-btn${activeTab === "history" ? " active" : ""}`}
					onClick={() => setActiveTab("history")}
				>
					{t("settingsPromptHistory")}
				</button>
			</div>

			{activeTab === "phrases" && (
				<>
					<div className="prompt-d-list">
						<div className={`prompt-d-item${settings.quickPhrasesEnabled ? "" : " off"}`}>
							<div
								className="prompt-d-row"
								role="switch"
								aria-checked={settings.quickPhrasesEnabled}
								tabIndex={0}
								onClick={() => onPatch({ quickPhrasesEnabled: !settings.quickPhrasesEnabled })}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										onPatch({ quickPhrasesEnabled: !settings.quickPhrasesEnabled });
									}
								}}
							>
								<span className="prompt-d-state">{settings.quickPhrasesEnabled ? <FiCheck /> : <FiCircle />}</span>
								<span className="prompt-d-main">
									<span className="prompt-d-name">{t("quickPhrasesEnabled")}</span>
									<span className="prompt-d-desc">{t("quickPhrasesDesc")}</span>
								</span>
							</div>
						</div>
						<div className={`prompt-d-item${settings.preserveDraftAcrossConversations ? "" : " off"}`}>
							<div
								className="prompt-d-row"
								role="switch"
								aria-checked={settings.preserveDraftAcrossConversations ?? false}
								tabIndex={0}
								onClick={() =>
									onPatch({
										preserveDraftAcrossConversations: !(settings.preserveDraftAcrossConversations ?? false),
									})
								}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										onPatch({
											preserveDraftAcrossConversations: !(settings.preserveDraftAcrossConversations ?? false),
										});
									}
								}}
							>
								<span className="prompt-d-state">
									{settings.preserveDraftAcrossConversations ? <FiCheck /> : <FiCircle />}
								</span>
								<span className="prompt-d-main">
									<span className="prompt-d-name">{t("preserveDraftAcrossConversations")}</span>
									<span className="prompt-d-desc">{t("preserveDraftAcrossConversationsDesc")}</span>
								</span>
							</div>
						</div>
					</div>

					<div className="prompt-d-tpl-save" style={{ marginTop: 12, marginBottom: 8 }}>
						<input
							className="prompt-d-tpl-input"
							placeholder={t("quickPhrasesPlaceholder")}
							value={quickNew}
							maxLength={200}
							onChange={(e) => setQuickNew(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && quickNew.trim()) {
									onPatch({ quickPhrases: [...settings.quickPhrases, quickNew.trim()] });
									setQuickNew("");
								}
							}}
						/>
						<button
							type="button"
							className="prompt-d-ico"
							title={t("quickPhrasesAdd")}
							disabled={!quickNew.trim()}
							onClick={() => {
								onPatch({ quickPhrases: [...settings.quickPhrases, quickNew.trim()] });
								setQuickNew("");
							}}
						>
							<FiPlus />
						</button>
					</div>

					{settings.quickPhrases.length === 0 ? (
						<p className="set-empty">{t("quickPhrasesEmpty")}</p>
					) : (
						<div className="prompt-d-list">
							{settings.quickPhrases.map((p, i) => (
								<div className="prompt-d-item" key={`${i}:${p}`}>
									<div
										className="prompt-d-row"
										onClick={() => {
											if (quickEdit?.index !== i) setQuickEdit({ index: i, value: p });
										}}
									>
										{quickEdit?.index === i ? (
											<input
												className="prompt-d-tpl-input"
												autoFocus
												value={quickEdit.value}
												maxLength={200}
												placeholder={t("quickPhrasesEditPh")}
												onClick={(e) => e.stopPropagation()}
												onChange={(e) => setQuickEdit({ index: i, value: e.target.value })}
												onKeyDown={(e) => {
													if (e.key === "Enter") commitQuickEdit();
													else if (e.key === "Escape") setQuickEdit(null);
												}}
												onBlur={commitQuickEdit}
											/>
										) : (
											<>
												<span className="prompt-d-main">
													<span
														className="prompt-d-name"
														title={p}
														style={{ overflow: "hidden", textOverflow: "ellipsis" }}
													>
														{p}
													</span>
												</span>
												<span className="prompt-d-row-actions" onClick={(e) => e.stopPropagation()}>
													<span className="prompt-d-reorder">
														<button
															type="button"
															className="prompt-d-ico"
															title={t("quickPhrasesMoveUp")}
															disabled={i === 0}
															onClick={() => {
																const next = [...settings.quickPhrases];
																[next[i - 1], next[i]] = [next[i], next[i - 1]];
																onPatch({ quickPhrases: next });
															}}
														>
															<FiChevronUp />
														</button>
														<button
															type="button"
															className="prompt-d-ico"
															title={t("quickPhrasesMoveDown")}
															disabled={i === settings.quickPhrases.length - 1}
															onClick={() => {
																const next = [...settings.quickPhrases];
																[next[i], next[i + 1]] = [next[i + 1], next[i]];
																onPatch({ quickPhrases: next });
															}}
														>
															<FiChevronDown />
														</button>
													</span>
													<button
														type="button"
														className="prompt-d-ico danger"
														title={t("quickPhrasesDelete")}
														onClick={() => onPatch({ quickPhrases: settings.quickPhrases.filter((_, j) => j !== i) })}
													>
														<FiTrash2 />
													</button>
												</span>
											</>
										)}
									</div>
								</div>
							))}
						</div>
					)}

					<div className="prompt-d-foot">
						<button
							type="button"
							className="prompt-d-link"
							onClick={() => {
								setQuickEdit(null);
								onPatch({ quickPhrases: quickPhraseDefaults(t) });
							}}
						>
							{t("quickPhrasesReset")}
						</button>
					</div>
				</>
			)}

			{activeTab === "complete" && (
				<div className="prompt-d-list">
					{/* 开关 */}
					<div className={`prompt-d-item${(settings.composerCompleteEnabled ?? true) ? "" : " off"}`}>
						<div
							className="prompt-d-row"
							role="switch"
							aria-checked={settings.composerCompleteEnabled ?? true}
							tabIndex={0}
							onClick={() => onPatch({ composerCompleteEnabled: !(settings.composerCompleteEnabled ?? true) })}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									onPatch({ composerCompleteEnabled: !(settings.composerCompleteEnabled ?? true) });
								}
							}}
						>
							<span className="prompt-d-state">
								{(settings.composerCompleteEnabled ?? true) ? <FiCheck /> : <FiCircle />}
							</span>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompleteEnabled")}</span>
								<span className="prompt-d-desc">{t("composerCompleteEnabledDesc")}</span>
							</span>
						</div>
					</div>

					<div className={`prompt-d-item${settings.composerCompleteAutoContinue ? "" : " off"}`}>
						<div
							className="prompt-d-row"
							role="switch"
							aria-checked={settings.composerCompleteAutoContinue ?? false}
							tabIndex={0}
							onClick={() =>
								onPatch({ composerCompleteAutoContinue: !(settings.composerCompleteAutoContinue ?? false) })
							}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									onPatch({ composerCompleteAutoContinue: !(settings.composerCompleteAutoContinue ?? false) });
								}
							}}
						>
							<span className="prompt-d-state">
								{settings.composerCompleteAutoContinue ? <FiCheck /> : <FiCircle />}
							</span>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompleteAutoContinue")}</span>
								<span className="prompt-d-desc">{t("composerCompleteAutoContinueDesc")}</span>
							</span>
						</div>
					</div>

					<div className={`prompt-d-item${(settings.composerCompleteWorkspaceContext ?? true) ? "" : " off"}`}>
						<div
							className="prompt-d-row"
							role="switch"
							aria-checked={settings.composerCompleteWorkspaceContext ?? true}
							tabIndex={0}
							onClick={() =>
								onPatch({
									composerCompleteWorkspaceContext: !(settings.composerCompleteWorkspaceContext ?? true),
								})
							}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									onPatch({
										composerCompleteWorkspaceContext: !(settings.composerCompleteWorkspaceContext ?? true),
									});
								}
							}}
						>
							<span className="prompt-d-state">
								{(settings.composerCompleteWorkspaceContext ?? true) ? <FiCheck /> : <FiCircle />}
							</span>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompleteWorkspaceContext")}</span>
								<span className="prompt-d-desc">{t("composerCompleteWorkspaceContextDesc")}</span>
							</span>
						</div>
					</div>

					{/* 下拉与参数 */}
					<div className="prompt-d-item">
						<div className="prompt-d-row" style={{ cursor: "default" }}>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompleteModel")}</span>
								<span className="prompt-d-desc">{t("composerCompleteModelDesc")}</span>
							</span>
							<select
								className="prompt-d-tpl-select"
								aria-label={t("composerCompleteModel")}
								value={selectedModel}
								onChange={(e) => onPatch({ composerCompleteModel: e.target.value || null })}
							>
								<option value="">{t("quickAskFollowModel")}</option>
								{!hasSelectedInCatalog && <option value={selectedModel}>{selectedModel}</option>}
								{models.map((m) => {
									const spec = `${m.provider}/${m.id}`;
									return (
										<option key={spec} value={spec}>
											{m.label && m.label !== m.id ? `${m.label} (${spec})` : spec}
										</option>
									);
								})}
							</select>
						</div>
					</div>

					<div className="prompt-d-item">
						<div className="prompt-d-row" style={{ cursor: "default" }}>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompleteContextScope")}</span>
								<span className="prompt-d-desc">{t("composerCompleteContextScopeDesc")}</span>
							</span>
							<select
								className="prompt-d-tpl-select"
								aria-label={t("composerCompleteContextScope")}
								value={settings.composerCompleteContextScope ?? "recent"}
								onChange={(e) =>
									onPatch({
										composerCompleteContextScope: e.target.value as "off" | "recent" | "last_assistant",
									})
								}
							>
								<option value="recent">{t("composerCompleteContextRecent")}</option>
								<option value="last_assistant">{t("composerCompleteContextLastAssistant")}</option>
								<option value="off">{t("composerCompleteContextOff")}</option>
							</select>
						</div>
					</div>

					<div className="prompt-d-item">
						<div className="prompt-d-row" style={{ cursor: "default" }}>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompleteMinChars")}</span>
								<span className="prompt-d-desc">{t("composerCompleteMinCharsDesc")}</span>
							</span>
							<input
								type="number"
								className="prompt-d-tpl-input"
								style={{ flex: "none", width: 64, textAlign: "center" }}
								aria-label={t("composerCompleteMinChars")}
								min={MIN_COMPOSER_COMPLETE_MIN_CHARS}
								max={MAX_COMPOSER_COMPLETE_MIN_CHARS}
								value={settings.composerCompleteMinChars ?? DEFAULT_COMPOSER_COMPLETE_MIN_CHARS}
								onChange={(e) => {
									const n = Number(e.target.value);
									if (!Number.isFinite(n)) return;
									const clamped = Math.min(
										MAX_COMPOSER_COMPLETE_MIN_CHARS,
										Math.max(MIN_COMPOSER_COMPLETE_MIN_CHARS, Math.round(n)),
									);
									onPatch({ composerCompleteMinChars: clamped });
								}}
							/>
						</div>
					</div>

					{/* 提示词 */}
					<div className={`prompt-d-item${openCompleteField === "prompt" ? " expanded" : ""}`}>
						<div
							className="prompt-d-row"
							onClick={() => {
								setOpenCompleteField(openCompleteField === "prompt" ? null : "prompt");
								setEditingCompleteField(null);
							}}
						>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompletePrompt")}</span>
								<span className="prompt-d-desc">{t("composerCompletePromptDesc")}</span>
							</span>
							<span className="prompt-d-row-actions" onClick={(e) => e.stopPropagation()}>
								{promptDraft !== DEFAULT_COMPOSER_COMPLETE_PROMPT && (
									<button
										type="button"
										className="prompt-d-ico"
										title={t("composerCompletePromptReset")}
										onClick={() => {
											setPromptDraft(DEFAULT_COMPOSER_COMPLETE_PROMPT);
											onPatch({ composerCompletePrompt: DEFAULT_COMPOSER_COMPLETE_PROMPT });
										}}
									>
										<FiRotateCcw />
									</button>
								)}
								<button
									type="button"
									className={`prompt-d-ico${openCompleteField === "prompt" ? " active" : ""}`}
									aria-expanded={openCompleteField === "prompt"}
									title={t("composerCompletePrompt")}
									onClick={() => {
										setOpenCompleteField(openCompleteField === "prompt" ? null : "prompt");
										setEditingCompleteField(null);
									}}
								>
									<FiEye />
								</button>
							</span>
						</div>
						{openCompleteField === "prompt" && (
							<div className="prompt-d-fold">
								{editingCompleteField === "prompt" ? (
									<textarea
										className="prompt-d-textarea"
										rows={6}
										autoFocus
										value={promptDraft}
										onChange={(e) => setPromptDraft(e.target.value)}
										onBlur={() => {
											setEditingCompleteField(null);
											const trimmed = promptDraft.trim();
											const next = trimmed || DEFAULT_COMPOSER_COMPLETE_PROMPT;
											setPromptDraft(next);
											if (next !== settings.composerCompletePrompt) {
												onPatch({ composerCompletePrompt: next });
											}
										}}
										onKeyDown={(e) => {
											if ((e.metaKey || e.ctrlKey) && e.key === "Enter") e.currentTarget.blur();
										}}
									/>
								) : (
									<pre className="prompt-d-content editable" onClick={() => setEditingCompleteField("prompt")}>
										{promptDraft}
									</pre>
								)}
							</div>
						)}
					</div>

					{/* 参考风格/示例：原地折叠 + 点击内容变输入框 */}
					<div className={`prompt-d-item${openCompleteField === "ref" ? " expanded" : ""}`}>
						<div
							className="prompt-d-row"
							onClick={() => {
								setOpenCompleteField(openCompleteField === "ref" ? null : "ref");
								setEditingCompleteField(null);
							}}
						>
							<span className="prompt-d-main">
								<span className="prompt-d-name">{t("composerCompleteReference")}</span>
								<span className="prompt-d-desc">{t("composerCompleteReferenceDesc")}</span>
							</span>
							<span className="prompt-d-row-actions" onClick={(e) => e.stopPropagation()}>
								<button
									type="button"
									className={`prompt-d-ico${openCompleteField === "ref" ? " active" : ""}`}
									aria-expanded={openCompleteField === "ref"}
									title={t("composerCompleteReference")}
									onClick={() => {
										setOpenCompleteField(openCompleteField === "ref" ? null : "ref");
										setEditingCompleteField(null);
									}}
								>
									<FiEye />
								</button>
							</span>
						</div>
						{openCompleteField === "ref" && (
							<div className="prompt-d-fold">
								{editingCompleteField === "ref" ? (
									<textarea
										className="prompt-d-textarea"
										rows={6}
										autoFocus
										placeholder={t("composerCompleteReferencePlaceholder")}
										value={refDraft}
										onChange={(e) => setRefDraft(e.target.value)}
										onBlur={() => {
											setEditingCompleteField(null);
											if (refDraft !== (settings.composerCompleteReference ?? "")) {
												onPatch({ composerCompleteReference: refDraft });
											}
										}}
										onKeyDown={(e) => {
											if ((e.metaKey || e.ctrlKey) && e.key === "Enter") e.currentTarget.blur();
										}}
									/>
								) : (
									<pre
										className={`prompt-d-content editable${refDraft.trim() ? "" : " empty"}`}
										onClick={() => setEditingCompleteField("ref")}
									>
										{refDraft.trim() ? refDraft : t("composerCompleteReferencePlaceholder")}
									</pre>
								)}
							</div>
						)}
					</div>
				</div>
			)}

			{activeTab === "history" && <PromptHistoryTab phCount={phCount} onRefreshCount={onRefreshCount} />}
			{activeTab === "phrases" && <RecapSettings models={models} />}
		</div>
	);
}
