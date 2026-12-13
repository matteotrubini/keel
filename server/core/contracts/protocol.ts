/**
 * 契约包的最小协议片段：只收**引擎无关**的能力形状。
 *
 * 为什么单独一份：能力位是"引擎能做什么"的契约，宿主、设置页、CLI 都读它；
 * 它不该依赖任何一方的实现（也不该依赖 UI 的客户端消息表）。
 */
export interface AgentEngineCapabilities {
	remoteSsh: boolean;
	sandboxes: boolean;
	workspaceRoots: boolean;

	conversationRef: boolean;
	pageRef: boolean;
	presentFiles: boolean;

	planMode: boolean;
	delegateMode: boolean;
	subagents: boolean;

	toolPromptOverride: boolean;
	lazyTools: boolean;
	softCap: boolean;

	treeFork: boolean;
	messageEdit: boolean;
	steer?: boolean;
	ephemeralChat?: boolean;
}

export interface UiAgentPreset {
	id: string;
	trust: "system" | "user";
	isDefault: boolean;
	name?: string;
	description?: string;
	nameEn?: string;
	descriptionEn?: string;
	order?: number;
	broken?: string;
}

export interface DshPermissionOption {
	value: string;
	name: string;
	description?: string;
	nameEn?: string;
	descriptionEn?: string;
}
