import type { SlashCommandInfo } from "../types";
import { useT } from "../i18n";
import { HostIcon } from "../host-icon";
import { ENGINE_CATALOG } from "../../../server/core/runtime/engine-catalog";

export interface SlashHelpModalProps {
	engine?: string;
	helpWidth?: number;
	commands: readonly SlashCommandInfo[];
	sourceLabel: Record<SlashCommandInfo["source"], string>;
	slashDesc: (c: SlashCommandInfo) => string;
	slashHint: (c: SlashCommandInfo) => string;
	onClose: () => void;
}

export function SlashHelpModal({
	engine,
	helpWidth,
	commands,
	sourceLabel,
	slashDesc,
	slashHint,
	onClose,
}: SlashHelpModalProps) {
	const t = useT();
	const engineDisplayName = engine
		? (ENGINE_CATALOG[engine as keyof typeof ENGINE_CATALOG]?.name ?? engine.toUpperCase())
		: "";
	return (
		<div className="modal-backdrop" onClick={onClose}>
			<div
				className="slash-help"
				style={helpWidth ? { width: helpWidth } : undefined}
				onClick={(e) => e.stopPropagation()}
			>
				<div className="slash-help-head">
					<span>
						<HostIcon name="zap" />{" "}
						{engineDisplayName ? `${engineDisplayName} ${t("slashCommands")}` : t("slashHelpTitle")}
					</span>
					<button type="button" className="btn" onClick={onClose}>
						{t("close")}
					</button>
				</div>
				<div className="slash-help-body">
					{commands.length === 0 ? (
						<div className="slash-help-empty">{t("slashLoading")}</div>
					) : (
						commands.map((c) => (
							<div className="slash-help-row" key={c.name}>
								<span className="slash-help-cmd">/{c.name}</span>
								<span className={`slash-source ${c.source}`}>{sourceLabel[c.source]}</span>
								<span className="slash-help-desc">
									{slashDesc(c)}
									{c.argumentHint && <span className="slash-hint">{slashHint(c)}</span>}
								</span>
							</div>
						))
					)}
				</div>
			</div>
		</div>
	);
}
