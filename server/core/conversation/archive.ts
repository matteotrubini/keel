/**
 * 归档进出：把一份会话变成可搬走的字节，以及从字节搬回来。
 *
 * 关键取舍——**归档是双表示**（规范日志 + 源引擎原生转录原样字节）：
 * 同引擎在同一台机器上可以「还原」（无损、能原生 resume），
 * 换了引擎才有「合成」（有损）与「交接」（更损）。只带规范日志的归档会被标成 `condensed`，
 * 谁读谁就知道自己拿到的不是原件。
 */
import { defaultVerify } from "./convert.js";
import { digestId } from "./ids.js";
import type { ConversationHooks, ConversationPorts } from "./ports.js";
import type { BundledTranscript } from "./ports.js";
import type {
	ConversionMode,
	ConversionReason,
	ConversationRecord,
	EngineId,
	MigrationReceipt,
	SinkReceipt,
} from "./types.js";

export interface ArchiveDeps {
	ports: ConversationPorts;
	hooks?: ConversationHooks;
}

export interface ExportOptions {
	password?: string;
	/** 默认带上原生转录；`false` 只导出规范日志（体积小，但不可还原）。 */
	includeTranscript?: boolean;
}

export interface ImportResult {
	id: string;
	engine: EngineId;
	mode: ConversionMode;
	/** 无原生转录 / 引擎不可用时的交接素材。 */
	handoffContext?: string;
	receipt?: MigrationReceipt;
	reason?: ConversionReason;
	/** 导入时因 id 重复而重排过（原 id 留在这里）。 */
	remappedFrom?: string;
}

/** 当前承载这份会话的转录文件（最后一次迁移的落点，或导入时记下的来源）。 */
function transcriptPathOf(record: ConversationRecord): string | undefined {
	const migrations = record.provenance.migrations ?? [];
	for (let index = migrations.length - 1; index >= 0; index -= 1) {
		const receipt = migrations[index];
		if (receipt.targetPath && receipt.to === record.provenance.engine) return receipt.targetPath;
	}
	return record.provenance.origin?.path;
}

export async function exportConversation(
	deps: ArchiveDeps,
	id: string,
	options: ExportOptions = {},
): Promise<Uint8Array> {
	const record = await deps.ports.store.load(id);
	if (!record) throw new Error(`conversation not found: ${id}`);

	const transcripts: BundledTranscript[] = [];
	const path = transcriptPathOf(record);
	if (options.includeTranscript !== false && path) {
		try {
			const text = await deps.ports.files.readFile(path);
			// 只有「这份转录确实属于当前引擎」才随行带走：带错引擎的原生转录比不带更危险。
			if (text && record.provenance.driverSessionId) {
				transcripts.push({
					engine: record.provenance.engine,
					sessionId: record.provenance.driverSessionId,
					text,
				});
			}
		} catch {
			// 转录被删了就导成 condensed，不假装自己有原件。
		}
	}

	return deps.ports.bundle.encode({
		record,
		transcripts,
		...(options.password ? { password: options.password } : {}),
	});
}

export interface ImportOptions {
	password?: string;
	/** 覆盖导入后的 scope（例如导进另一个项目）。 */
	scope?: string;
}

export async function importConversation(
	deps: ArchiveDeps,
	bytes: Uint8Array,
	options: ImportOptions = {},
): Promise<ImportResult> {
	const contents = await deps.ports.bundle.decode(bytes, options.password ? { password: options.password } : {});
	const incoming = contents.record;

	// 同 id 已存在：换一个新 id，别把本地的同名会话覆盖掉（导出的是「那一份」，不是「那一格」）。
	let remappedFrom: string | undefined;
	let id = incoming.id;
	if (await deps.ports.store.load(id)) {
		remappedFrom = incoming.id;
		id = `${incoming.id}-${digestId(incoming.id, String(incoming.updatedAt)).slice(0, 8)}`;
	}

	const engine = contents.manifest.engine;
	const record: ConversationRecord = {
		...incoming,
		id,
		...(options.scope ? { scope: options.scope } : {}),
		provenance: {
			...incoming.provenance,
			engine,
			driverSessionId: undefined,
			origin: {
				engine,
				sessionId: contents.manifest.sessionId ?? "",
				importedAt: Date.now(),
				fingerprint: digestId(id, String(incoming.updatedAt)),
			},
			migrations: incoming.provenance.migrations ?? [],
		},
	};
	// 先落记录：还原失败也不能把这份会话丢掉（宁可交接，也不许导进来什么都没有）。
	await deps.ports.store.save(record);

	const transcript = contents.transcripts.find((item) => item.engine === engine);
	if (!transcript) {
		const context = deps.ports.digest.compose(record, { target: engine });
		return {
			id,
			engine,
			mode: "handoff",
			handoffContext: context,
			reason: "no-bundled-transcript",
			...(remappedFrom ? { remappedFrom } : {}),
		};
	}

	const sink = deps.ports.engines.sink(engine);
	const root = deps.ports.locator.rootFor(engine);
	if (!sink?.restore) {
		const context = deps.ports.digest.compose(record, { target: engine });
		return {
			id,
			engine,
			mode: "handoff",
			handoffContext: context,
			reason: "no-sink",
			...(remappedFrom ? { remappedFrom } : {}),
		};
	}
	if (!root) {
		const context = deps.ports.digest.compose(record, { target: engine });
		return {
			id,
			engine,
			mode: "handoff",
			handoffContext: context,
			reason: "engine-unavailable",
			...(remappedFrom ? { remappedFrom } : {}),
		};
	}

	const tmp = await deps.ports.files.uniqTmp(`${root}/${engine}-${id}.jsonl`);
	const receipt = await sink.restore(transcript, record, { root, files: deps.ports.files, tmpPath: tmp });
	if (!receipt) {
		await deps.ports.files.rm(tmp);
		const context = deps.ports.digest.compose(record, { target: engine });
		return {
			id,
			engine,
			mode: "handoff",
			handoffContext: context,
			reason: "no-bundled-transcript",
			...(remappedFrom ? { remappedFrom } : {}),
		};
	}

	const verify = await defaultVerify(sink, receipt, record, { ports: deps.ports, hooks: deps.hooks ?? {} }, root, tmp);
	if (!verify.ok) {
		await deps.ports.files.rm(tmp);
		const context = deps.ports.digest.compose(record, { target: engine });
		return {
			id,
			engine,
			mode: "handoff",
			handoffContext: context,
			reason: "verify-failed",
			...(remappedFrom ? { remappedFrom } : {}),
		};
	}

	await deps.ports.files.rename(tmp, receipt.targetPath);
	const migration = receiptToMigration(receipt, engine, "restore", incoming.provenance.engine);
	const next: ConversationRecord = {
		...record,
		updatedAt: Date.now(),
		provenance: {
			...record.provenance,
			engine,
			driverSessionId: receipt.targetSessionId,
			migrations: [...(record.provenance.migrations ?? []), migration],
		},
	};
	await deps.ports.store.save(next);
	return { id, engine, mode: "restore", receipt: migration, ...(remappedFrom ? { remappedFrom } : {}) };
}

function receiptToMigration(
	receipt: SinkReceipt,
	engine: EngineId,
	mode: ConversionMode,
	from: EngineId,
): MigrationReceipt {
	return {
		id: `mig-${engine}-${Date.now()}`,
		at: Date.now(),
		from,
		to: engine,
		mode,
		targetSessionId: receipt.targetSessionId,
		targetPath: receipt.targetPath,
		coverage: "complete",
		dropped: receipt.dropped,
		messages: receipt.messages,
		bytes: receipt.bytes,
	};
}
