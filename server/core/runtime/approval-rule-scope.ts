/**
 * 规则作用域判定：这条规则管不管这次调用。
 *
 * 为什么单独一个文件：两条匹配路径（正则/整表 vs 单次命中）都要用它，写在 `approval-rules.ts` 里
 * 会各抄一份（历史上就是一处改了、另一处没改）。这里只有一个实现，两边都调它。
 *
 * 边界：只管「作用域」——能力过滤 + 工具名匹配；资源匹配（path / command / outside_workspace）仍归调用方。
 */
import type { ApprovalRule } from "./approval-rules.js";
import { conversationToolAllowed } from "./conversation-tool-names.js";

/**
 * 能力过滤先于名字匹配：带 `capabilities` 的规则只作用于声明了对应能力的调用；
 * 调用方拿不到能力（pi 侧 / 未知来源的 MCP 工具）时不命中，仍由名字匹配兜底。
 */
export function ruleCapabilityApplies(rule: ApprovalRule, capabilities?: readonly string[]): boolean {
	if (!rule.capabilities || rule.capabilities.length === 0) return true;
	if (!capabilities || capabilities.length === 0) return false;
	const have = new Set(capabilities);
	return rule.capabilities.some((cap) => have.has(cap));
}

/** 名字匹配：`tools: []` 只在写了能力时才算通配（能力就是它的作用范围）。 */
export function ruleToolMatches(rule: ApprovalRule, toolName: string): boolean {
	const targetTools = rule.tools.map((tool) => tool.trim().toLowerCase());
	if (targetTools.length === 0) return (rule.capabilities?.length ?? 0) > 0;
	return targetTools.includes("*") || conversationToolAllowed(new Set(targetTools), toolName.trim().toLowerCase());
}
