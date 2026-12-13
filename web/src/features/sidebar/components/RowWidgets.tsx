import type { ButtonHTMLAttributes, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import type { JSX } from "react";
import { FiCheck } from "react-icons/fi";
import { useT, type Translate } from "../../../i18n";
import type { ConversationSummary } from "../../../types";
import { formatModified } from "../model";
import type { RowStatusKind } from "../row-status";
import { HalfRingSpinner } from "../../../components/HalfRingSpinner";

export function RowMain({
	editing,
	children,
	className,
	title,
	...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { editing: boolean }) {
	if (editing)
		return (
			<div className={`${className ?? ""} renaming`} title={title}>
				{children}
			</div>
		);
	return (
		<button type="button" className={className} title={title} {...rest}>
			{children}
		</button>
	);
}

export function SubagentTreeBadge({
	count,
	isCollapsed,
	hasStreaming,
	hasQuestion,
	hasError,
	onToggle,
}: {
	count: number;
	isCollapsed: boolean;
	hasStreaming: boolean;
	hasQuestion: boolean;
	hasError: boolean;
	onToggle: () => void;
}) {
	const t = useT();
	const action = isCollapsed ? t("expandSubagents") : t("collapseSubagents");
	const label = `${count} ${t("subagentBadge")} · ${action}`;
	const statusClass = hasStreaming ? " has-streaming" : hasQuestion ? " has-question" : hasError ? " has-error" : "";
	return (
		<span
			role="button"
			tabIndex={0}
			className={`subagents-toggle-badge${isCollapsed ? " is-collapsed" : ""}${statusClass}`}
			title={label}
			aria-label={label}
			aria-expanded={!isCollapsed}
			onClick={(e) => {
				e.stopPropagation();
				onToggle();
			}}
			onKeyDown={(e) => {
				if (e.key !== "Enter" && e.key !== " ") return;
				e.preventDefault();
				e.stopPropagation();
				onToggle();
			}}
		>
			{hasStreaming ? (
				<span className="subagent-dot streaming" aria-hidden="true" />
			) : hasQuestion ? (
				<span className="subagent-dot question" aria-hidden="true">
					?
				</span>
			) : hasError ? (
				<span className="subagent-dot error" aria-hidden="true" />
			) : null}
			<span className="subagents-count-text">{count}</span>
		</span>
	);
}

export function EngineGlyph({
	engine,
	className,
	title,
	ariaLabel,
}: {
	engine?: string;
	className?: string;
	title?: string;
	ariaLabel?: string;
}) {
	const key = (engine ?? "pi").toLowerCase();
	const label = title ?? key.toUpperCase();
	const cls = className ? `lp-engine-glyph ${className}` : "lp-engine-glyph";
	const ariaHidden = ariaLabel ? undefined : true;
	if (key === "claude") {
		return (
			<span className={cls} data-engine="claude" title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
				<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd">
					<path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" />
				</svg>
			</span>
		);
	}
	if (key === "codex") {
		return (
			<span className={cls} data-engine="codex" title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
				<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd">
					<path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
				</svg>
			</span>
		);
	}
	if (key === "agy") {
		return (
			<span className={cls} data-engine="agy" title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
				<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd">
					<path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" />
				</svg>
			</span>
		);
	}
	if (key === "opencode") {
		return (
			<span className={cls} data-engine="opencode" title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<rect x="4" y="4" width="16" height="16" rx="3" />
					<path d="M9 9h6v6H9z" />
				</svg>
			</span>
		);
	}
	if (key === "dsh") {
		return (
			<span className={cls} data-engine="dsh" title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
				<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd">
					<path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" />
				</svg>
			</span>
		);
	}
	if (key === "keel") {
		return (
			<span className={cls} data-engine="keel" title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<polygon points="12 3 21 8.5 21 15.5 12 21 3 15.5 3 8.5 12 3" />
					<path d="M12 12 21 8.5" />
					<path d="M12 12v9" />
					<path d="M12 12 3 8.5" />
				</svg>
			</span>
		);
	}
	if (key === "durable") {
		return (
			<span className={cls} data-engine="durable" title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
					<path d="m9.5 12 1.8 1.8 3.4-3.6" />
				</svg>
			</span>
		);
	}
	return (
		<span className={cls} data-engine={key} title={label} aria-label={ariaLabel} aria-hidden={ariaHidden}>
			<svg
				width="14"
				height="14"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
				strokeLinecap="round"
				strokeLinejoin="round"
			>
				<path d="M4.5 7.5c2.2-1 4.5-1 7.5-1h7.5" />
				<path d="M9.5 6.8v10.7c0 .8-.4 1.5-1 1.8" />
				<path d="M15.5 6.8v8.4c0 1.9.9 3.3 2.5 3.3.7 0 1.3-.3 1.7-.8" />
			</svg>
		</span>
	);
}

/**
 * 完成证据角标：只标「没核对通过」的三种裁决，`pass` 不占位（免噪声）。
 * 详情（哪些文件/命令没对上）在完成通知与 get_result 里，这里只负责别让未验证看起来像已验证。
 */
export function subagentVerdictBadge(c: ConversationSummary, t: Translate) {
	const verdict = c.subagentVerdict;
	if (!verdict || verdict === "pass") return null;
	const meta =
		verdict === "blocked"
			? { kind: "blocked", label: t("subagentVerdictBlocked") }
			: verdict === "partial"
				? { kind: "partial", label: t("subagentVerdictPartial") }
				: { kind: "unverified", label: t("subagentVerdictUnverified") };
	return (
		<span className={`category-badge-pill evidence-${meta.kind}`} title={t("subagentVerdictHint")}>
			{meta.label}
		</span>
	);
}

export function ConversationRowIndicator({ children, time }: { children: ReactNode; time?: string }) {
	if (children) return <span className="conv-indicator-slot">{children}</span>;
	return time ? <span className="conv-time">{time}</span> : null;
}

/**
 * 行尾状态角标的唯一渲染出口。**优先级由 `../row-status.ts` 单源裁定**（`rowStatusOf`），
 * 这里只认「最终该显示哪一种」——两族行各写一份 `<span className="status-*">` 时，
 * 类名/标题/顺序一定会漂移（以前就有过：历史行少了完成待看的脉冲态）。
 */
export type { RowStatusKind };

export function RowStatusIndicator({
	kind,
	time,
	title,
	questionClickable,
	onQuestionClick,
}: {
	kind?: RowStatusKind;
	/** 时间戳（毫秒）：只在没有状态图标时显示（`ConversationRowIndicator` 的既有口径）。 */
	time?: number;
	title?: string;
	/** 问卷角标可点（跨端行「看一眼问题」）。 */
	questionClickable?: boolean;
	onQuestionClick?: (event: ReactMouseEvent<HTMLSpanElement>) => void;
}) {
	const t = useT();
	const content = (() => {
		switch (kind) {
			case "switching":
				return <HalfRingSpinner className="status-spinner-right" />;
			case "question":
				return (
					<span
						className={`status-question-right${questionClickable ? " clickable" : ""}`}
						style={questionClickable ? { cursor: "pointer" } : undefined}
						title={title ?? t("waitingQuestionBadge")}
						onClick={onQuestionClick}
					>
						?
					</span>
				);
			case "streaming":
				return <div className="status-spinner-right" title={title ?? t("streaming")} />;
			case "error":
				return (
					<span className="status-error-right" title={title ?? t("nativeCliSession.error")}>
						!
					</span>
				);
			case "running":
				return <span className="status-pulse-right" title={title ?? t("tabRunning")} />;
			case "unread":
				return (
					<span className="status-unread-right" title={title ?? t("completedUnreadTooltip")}>
						<FiCheck size={13} strokeWidth={3} aria-hidden="true" />
					</span>
				);
			default:
				return null;
		}
	})();
	return <ConversationRowIndicator time={time ? formatModified(time) : undefined}>{content}</ConversationRowIndicator>;
}

/**
 * 交接来源徽标：这条对话是"接续自另一个引擎"的。
 * 出处来自 `ConversationSummary.handoffFrom`（服务端投影），悬停显示来源引擎与对话 id。
 */
export function handoffBadge(c: ConversationSummary, t: Translate): JSX.Element | null {
	const from = c.handoffFrom;
	if (!from) return null;
	return (
		<span
			className="category-badge-pill handoff"
			title={t("handoffFromTip", { engine: from.engine, id: from.conversationId })}
		>
			{t("handoffBadge", { engine: from.engine })}
		</span>
	);
}
