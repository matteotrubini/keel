import { describe, expect, it, vi } from "vitest";
import { createCoreSlashCommands } from "../../server/core-commands-adapter.js";
import { SlashCommandsService } from "../../server/slash-commands.js";
import { feedTurn } from "../../server/core/runtime/domains/turns/feed.js";
import { guardSession, retireSession, SessionRetiredError } from "../../server/core/runtime/session-turns.js";

function makeSession(commandName = "extension-echo") {
	const prompt = vi.fn(async (_text: string, _options?: unknown) => {});
	const session = {
		extensionRunner: {
			getCommand: vi.fn((name: string) => (name === commandName ? { invocationName: commandName } : undefined)),
		},
		prompt,
		dispose: vi.fn(),
	};
	return guardSession(session);
}

function makeActions(session: unknown) {
	return {
		clientId: "c1",
		newChat: vi.fn(async () => true),
		prompt: vi.fn(async () => {}),
		setCwd: vi.fn(async () => {}),
		setModel: vi.fn(async () => {}),
		setThinking: vi.fn(),
		refreshSessions: vi.fn(async () => {}),
		ensureSession: vi.fn(async () => session),
	};
}

describe("extension slash commands & template expansion", () => {
	it("dispatches a registered extension command via core adapter using ensureSession + runTurn", async () => {
		const session = makeSession();
		const port = createCoreSlashCommands({
			emit: vi.fn(),
			cwd: () => "/workspace",
			getSession: () => undefined,
		});
		const actions = makeActions(session);

		await expect(port.exec!("/extension-echo hello world", actions)).resolves.toBe(true);
		expect(actions.ensureSession).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.getCommand).toHaveBeenCalledWith("extension-echo");
		expect(session.prompt).toHaveBeenCalledWith("/extension-echo hello world");
	});

	it("preserves extension commands without arguments", async () => {
		const session = makeSession();
		const port = createCoreSlashCommands({
			emit: vi.fn(),
			cwd: () => "/workspace",
			getSession: () => session,
		});
		const actions = makeActions(session);

		await expect(port.exec!("/extension-echo", actions)).resolves.toBe(true);
		expect(session.prompt).toHaveBeenCalledWith("/extension-echo");
	});

	it("fails closed when the target session is retired", async () => {
		const session = makeSession();
		retireSession(session);
		const port = createCoreSlashCommands({
			emit: vi.fn(),
			cwd: () => "/workspace",
			getSession: () => session,
		});
		const actions = makeActions(session);

		await expect(port.exec!("/extension-echo hi", actions)).rejects.toBeInstanceOf(SessionRetiredError);
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("falls through for unknown commands and feedTurn enables expandPromptTemplates", async () => {
		const session = makeSession();
		const port = createCoreSlashCommands({
			emit: vi.fn(),
			cwd: () => "/workspace",
			getSession: () => session,
		});
		const actions = makeActions(session);

		await expect(port.exec!("/skill:my-skill arg", actions)).resolves.toBe(false);
		expect(session.prompt).not.toHaveBeenCalled();

		await feedTurn(session as any, "/skill:my-skill arg");
		expect(session.prompt).toHaveBeenCalledWith("/skill:my-skill arg", {
			expandPromptTemplates: true,
			source: "rpc",
		});
	});

	it("SlashCommandsService calls host.execExtensionCommand when provided", async () => {
		const execExtensionCommand = vi.fn(async () => true);
		const service = new SlashCommandsService({
			emit: vi.fn(),
			cwd: () => "/workspace",
			newChat: async () => {},
			setModel: async () => {},
			setCwd: async () => {},
			setThinking: () => {},
			refreshSessions: async () => {},
			execExtensionCommand,
		});

		await expect(service.exec("extension-echo", "arg")).resolves.toBe(true);
		expect(execExtensionCommand).toHaveBeenCalledWith("extension-echo", "arg");
	});
});
