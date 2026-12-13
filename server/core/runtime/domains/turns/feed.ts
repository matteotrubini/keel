import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { promptSession, SessionRetiredError } from "../../session-turns.js";
import type {
	TurnCapableSession,
	TurnImageContent,
	TurnInput,
	TurnPromptDisposition,
} from "../../contracts/session.js";

export interface FeedTurnOptions {
	deliverAs?: "steer" | "followUp";
	onDisposition?(disposition: TurnPromptDisposition): void;
}

function textOf(input: string | TurnInput): string {
	return typeof input === "string" ? input : input.text;
}

function imagesOf(input: string | TurnInput): TurnImageContent[] | undefined {
	return typeof input === "string" ? undefined : input.images;
}

/**
 * 新树里唯一碰 SDK 喂轮入口的地方：`session-turns.ts` 仍是唯一出口（#958）。
 *
 * 运行模式只改变 SDK 的 `streamingBehavior`，正文与图片始终来自同一个 `TurnInput`。
 */
export function feedTurn(
	session: TurnCapableSession,
	input: string | TurnInput,
	options: FeedTurnOptions = {},
): Promise<void> {
	return promptSession(session as unknown as AgentSession, textOf(input), {
		expandPromptTemplates: true,
		...(options.deliverAs ? { deliverAs: options.deliverAs } : {}),
		...(imagesOf(input)?.length ? { images: imagesOf(input) } : {}),
		...(options.onDisposition ? { onDisposition: options.onDisposition } : {}),
	});
}

export function feedSteer(
	session: TurnCapableSession,
	input: string | TurnInput,
	options: Pick<FeedTurnOptions, "onDisposition"> = {},
): Promise<void> {
	const images = imagesOf(input);
	return promptSession(session as unknown as AgentSession, textOf(input), {
		deliverAs: "steer",
		...(images?.length ? { images } : {}),
		...(options.onDisposition ? { onDisposition: options.onDisposition } : {}),
	});
}

/** 唯一喂轮出口之外的边界只通过此守卫识别会话退役错误，不直接引用 `session-turns.js`。 */
export function isSessionRetiredError(error: unknown): boolean {
	return error instanceof SessionRetiredError || (error instanceof Error && error.name === "SessionRetiredError");
}
