import { useMemo, useState, type ReactNode } from "react";
import {
	FiArchive,
	FiBookOpen,
	FiCheckCircle,
	FiChevronDown,
	FiChevronRight,
	FiClock,
	FiCopy,
	FiEye,
} from "react-icons/fi";
import { appResourceCrossOrigin, appResourceUrl } from "../../../base-url";
import { fetchCompactedHistory, useCompactedHistory } from "../../../compacted-history-state";
import { CollapsibleHead } from "../../../components/CollapsibleHead";
import { Markdown } from "../../../components/Markdown";
import { openFilePreview } from "../../../file-preview-bridge";
import { formatSize } from "../../../format-bytes";
import { HostIcon } from "../../../host-icon";
import { useT } from "../../../i18n";
import { openImageLightbox } from "../../../image-lightbox-bridge";
import type { SkillBlock } from "../../../skill-block";
import type { AttachmentCardDetails } from "../../../../../server/core/runtime/contracts/attachment-cards.js";
import { attachmentCardView, openablePath } from "../../../attachment-card";
import type { UiMessage } from "../../../types";
import { useCopyFeedback } from "../../../use-copy-feedback";
import { asText, formatTime } from "../message-helpers";

function stripFileWrapper(text: string): string {
	const m = text.match(/^\s*<file path="[^"]*"(?:\s+lines="[^"]*")?>\s*```\s*\n?([\s\S]*?)\n?```\s*<\/file>\s*$/);
	if (m) return m[1].trim();
	const vb = text.match(/^\s*<vision-bridge>\s*([\s\S]*?)\s*<\/vision-bridge>\s*$/);
	return vb ? vb[1].trim() : text.trim();
}

export function AttachmentCard({ message, forceOpen = false }: { message: UiMessage; forceOpen?: boolean }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const shown = open || forceOpen;
	const details = (message.details ?? {}) as AttachmentCardDetails;
	// 卡片的真值是 content：手里真有图就渲染图。`mode` 只说明「凭什么打开」——
	// 说 reference 也不能把已经带在 content 里的图藏掉（旧版 universal 引擎的历史卡片
	// 就是 reference + 内嵌图，见 #1144）。`dataUrl` 缺失（过大被投影截断）才退回引用态。
	const image = message.content.find((b) => b.type === "image") as { type: "image"; dataUrl?: string } | undefined;
	const view = attachmentCardView(details, { hasImage: Boolean(image?.dataUrl) });
	const name = details.name ?? details.path ?? t("attachment");
	const filePath = openablePath(details);
	const safePageHref = details.path && /^https?:\/\//i.test(details.path.trim()) ? details.path.trim() : null;

	const text = message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n");
	const clean = stripFileWrapper(text);
	const canCopy = view.expandable && clean.length > 0;
	const badge =
		view.badge.withSize && Number.isFinite(details.size)
			? `${t(view.badge.key, view.badge.params)} · ${formatSize(details.size)}`
			: t(view.badge.key, view.badge.params);

	return (
		<div className={view.cardClass}>
			<CollapsibleHead
				open={shown}
				headClassName="attachcard-head"
				titleText={view.expandable ? (shown ? t("collapseMsg") : t("expandMsg")) : name}
				onToggle={() => setOpen((v) => (forceOpen ? true : !v))}
				interactive={view.expandable}
				toggle={
					view.expandable ? (
						<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>
					) : null
				}
				icon={<HostIcon name={view.icon} />}
				iconClassName="attachcard-icon"
				titleClassName="attachcard-name"
				after={
					<>
						{details.path &&
							(view.path === "link" ? (
								safePageHref ? (
									<a className="attachcard-path attachcard-link" href={safePageHref} target="_blank" rel="noreferrer">
										{details.path}
									</a>
								) : (
									<span className="attachcard-path">{details.path}</span>
								)
							) : view.path === "preview" && filePath ? (
								<span
									className="attachcard-path attachcard-path-clickable"
									title={t("fileOpenPreview")}
									onClick={(e) => {
										e.stopPropagation();
										openFilePreview({ path: filePath, name });
									}}
								>
									{details.path}
								</span>
							) : (
								<span className="attachcard-path">{details.path}</span>
							))}
						<span className={`attachcard-mode ${view.badgeClass}`}>{badge}</span>
						{canCopy && (
							<button
								type="button"
								className="chead-copy"
								title={copied ? t("copied") : t("copyMessage")}
								aria-label={t("copyMessage")}
								onClick={(e) => {
									e.stopPropagation();
									void copy(clean);
								}}
							>
								{copied ? <FiCheckCircle /> : <FiCopy />}
							</button>
						)}
					</>
				}
			>
				{name}
			</CollapsibleHead>
			{view.expandable &&
				shown &&
				(() => {
					const imgSrc = image?.dataUrl
						? image.dataUrl.startsWith("/")
							? appResourceUrl(image.dataUrl)
							: image.dataUrl
						: undefined;
					return view.kind === "bridged" ? (
						<>
							<div className="attachcard-bridgenote">{t("bridgedVisionDetail")}</div>
							{imgSrc && (
								<div className="attachcard-image">
									<img
										crossOrigin={appResourceCrossOrigin(imgSrc)}
										src={imgSrc}
										loading="lazy"
										decoding="async"
										alt={name}
										className="attachcard-image-clickable"
										title={t("toolImageZoom")}
										onClick={() => openImageLightbox({ src: imgSrc, alt: name })}
									/>
								</div>
							)}
							{clean && <pre className="attachcard-content">{clean}</pre>}
						</>
					) : imgSrc ? (
						<div className="attachcard-image">
							<img
								crossOrigin={appResourceCrossOrigin(imgSrc)}
								src={imgSrc}
								loading="lazy"
								decoding="async"
								alt={name}
								className="attachcard-image-clickable"
								title={t("toolImageZoom")}
								onClick={() => openImageLightbox({ src: imgSrc, alt: name })}
							/>
						</div>
					) : (
						<pre className="attachcard-content">{clean}</pre>
					);
				})()}
			{view.refnote !== "none" && (
				<div className="attachcard-refnote">
					<span>
						{view.refnote === "folder"
							? t("folderNotExpanded")
							: Number.isFinite(details.size)
								? t("fileNotExpanded", { size: formatSize(details.size) })
								: t("fileNotExpandedNoSize")}
					</span>
					{view.refnote === "file" && filePath && (
						<button
							type="button"
							className="attachcard-ref-open"
							onClick={() => openFilePreview({ path: filePath, name })}
						>
							<FiEye /> {t("fileOpenPreview")}
						</button>
					)}
				</div>
			)}
		</div>
	);
}

function CompactedHistoryStream({
	messages,
	renderMessage,
}: {
	messages: UiMessage[];
	renderMessage: (m: UiMessage, toolResults: ReadonlyMap<string, UiMessage>) => ReactNode;
}) {
	const t = useT();
	const toolResults = useMemo(() => {
		const m = new Map<string, UiMessage>();
		for (const msg of messages) {
			if (msg.role === "toolResult" && msg.toolCallId) m.set(msg.toolCallId, msg);
		}
		return m;
	}, [messages]);

	return (
		<div className="compacted-history-stream">
			<div className="compacted-history-stream-header">
				<span className="compacted-history-badge">
					<FiArchive /> {t("compactedHistoryBadge")}
				</span>
				<span className="compacted-history-count">{t("compactedHistoryTurns", { count: messages.length })}</span>
			</div>
			<div className="compacted-history-messages">{messages.map((m) => renderMessage(m, toolResults))}</div>
		</div>
	);
}

export function CompactionCard({
	message,
	forceOpen = false,
	autoExpand = false,
	renderMessage,
}: {
	message: UiMessage;
	forceOpen?: boolean;
	autoExpand?: boolean;
	renderMessage: (m: UiMessage, toolResults: ReadonlyMap<string, UiMessage>) => ReactNode;
}) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const [prevAuto, setPrevAuto] = useState(autoExpand);
	if (autoExpand !== prevAuto) {
		setPrevAuto(autoExpand);
		if (autoExpand) setExpanded(true);
	}
	const shown = expanded || forceOpen;
	const historyState = useCompactedHistory(message.id);
	const [historyOpen, setHistoryOpen] = useState(false);
	const toggleHistory = () => {
		if (!historyOpen) {
			setHistoryOpen(true);
			if (historyState.status === "idle") {
				fetchCompactedHistory(message.id);
			}
		} else {
			setHistoryOpen(false);
		}
	};
	const text = message.content
		.map((b) => asText(b)?.text ?? "")
		.filter(Boolean)
		.join("\n");
	const tokens = typeof message.tokensBefore === "number" ? message.tokensBefore.toLocaleString() : null;
	return (
		<div className="msg msg-compactionSummary" data-role={message.role} data-msg-id={message.id}>
			<div className="msg-meta">
				<span className="msg-role">{t("role.compaction")}</span>
				{message.timestamp && <span className="msg-time">{formatTime(message.timestamp)}</span>}
			</div>
			<div className={`compaction-card${expanded ? " expanded" : ""}`}>
				<CollapsibleHead
					open={shown}
					headClassName="compaction-head"
					titleText={shown ? t("collapseMsg") : t("expandMsg")}
					onToggle={() => setExpanded((v) => (forceOpen ? true : !v))}
					toggle={<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>}
					icon={<FiArchive />}
					iconClassName="compaction-icon"
					titleClassName="compaction-title"
					after={
						text && (
							<button
								type="button"
								className="chead-copy"
								title={copied ? t("copied") : t("copyMessage")}
								aria-label={t("copyMessage")}
								onClick={(e) => {
									e.stopPropagation();
									void copy(text);
								}}
							>
								{copied ? <FiCheckCircle /> : <FiCopy />}
							</button>
						)
					}
				>
					{tokens ? t("compactionFrom", { tokens }) : t("role.compaction")}
				</CollapsibleHead>
				{shown && (
					<div className="compaction-body">
						<div className="compaction-summary">
							<Markdown text={text} />
						</div>
						<div className="compaction-hint">{t("compactionKeptHint")}</div>
						{message.historyAvailable !== false && (
							<>
								<div className="compacted-history-action">
									<button
										type="button"
										className="compacted-history-toggle-btn"
										data-disclosure=""
										onClick={toggleHistory}
										aria-expanded={historyOpen}
									>
										<span className="compacted-history-chevron">
											{historyOpen ? <FiChevronDown /> : <FiChevronRight />}
										</span>
										<FiClock className="compacted-history-clock-icon" />
										<span className="compacted-history-btn-text">
											{historyOpen ? t("hideCompactedHistory") : t("viewCompactedHistory")}
										</span>
										{historyState.status === "ready" && historyState.messages.length > 0 && (
											<span className="compacted-history-count-pill">
												{t("compactedHistoryTurns", { count: historyState.messages.length })}
											</span>
										)}
									</button>
								</div>
								{historyOpen && (
									<div className="compacted-history-panel">
										{historyState.status === "loading" && (
											<div className="compacted-history-loading">
												<span className="compact-pulse" />
												<span>{t("compactedHistoryLoading")}</span>
											</div>
										)}
										{historyState.status === "error" && (
											<div className="compacted-history-error">
												<span>
													{historyState.error === "compactedHistoryNotFound" ||
													historyState.error === "Compaction entry not found"
														? t("compactedHistoryNotFound")
														: historyState.error || t("compactedHistoryEmpty")}
												</span>
											</div>
										)}
										{historyState.status === "ready" && historyState.messages.length === 0 && (
											<div className="compacted-history-empty">{t("compactedHistoryEmpty")}</div>
										)}
										{historyState.status === "ready" && historyState.messages.length > 0 && (
											<CompactedHistoryStream messages={historyState.messages} renderMessage={renderMessage} />
										)}
									</div>
								)}
							</>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

export function SkillCard({ block, forceOpen = false }: { block: SkillBlock; forceOpen?: boolean }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const shown = expanded || forceOpen;
	return (
		<div className={`skillcard${expanded ? " expanded" : ""}`}>
			<CollapsibleHead
				open={shown}
				headClassName="skillcard-head"
				titleText={block.location}
				onToggle={() => setExpanded((v) => (forceOpen ? true : !v))}
				toggle={<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>}
				icon={<FiBookOpen />}
				iconClassName="skillcard-icon"
				titleClassName="skillcard-name"
				after={
					<>
						<span className="skillcard-path">{block.location}</span>
						<button
							type="button"
							className="chead-copy"
							title={copied ? t("copied") : t("copyMessage")}
							aria-label={t("copyMessage")}
							onClick={(e) => {
								e.stopPropagation();
								void copy(block.content);
							}}
						>
							{copied ? <FiCheckCircle /> : <FiCopy />}
						</button>
					</>
				}
			>
				{block.name}
			</CollapsibleHead>
			{shown && (
				<div className="skillcard-body">
					<Markdown text={block.content} />
				</div>
			)}
		</div>
	);
}
