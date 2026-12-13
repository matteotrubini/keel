/**
 * 归档编解码：**零依赖**的自描述容器（组件的边界守卫只允许 `node:` 与包内相对引用）。
 *
 * 布局：
 * ```text
 * 0..7    magic "CVBNDL01"
 * 8..11   uint32BE headerLength
 * 12..N   header JSON（utf8）：{ formatVersion, minReaderVersion, cipher, createdAt, manifest, entries[], kdf? }
 * N..     payload：各 entry 按 entries[].offset / bytes 连续排列（cipher=1 时整体是 GCM 密文）
 * ```
 *
 * 三条硬规则：
 * 1. 每条 entry 带 sha256，读的时候逐条校验（半个文件比没有文件更坏）；
 * 2. `minReaderVersion` 是版本闸门，读不了就明确拒绝，不做半懂不懂的解析；
 * 3. 加密只包 payload，不包 magic/header——否则连「这是什么文件」都读不出来。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import type { BundleCodec, BundleContents, BundleManifest, BundledTranscript } from "./ports.js";
import type { ConversationRecord } from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

const MAGIC = Buffer.from("CVBNDL01", "ascii");
export const BUNDLE_FORMAT_VERSION = 1;
export const MIN_READER_VERSION = 1;

const HEADER_LENGTH_BYTES = 4;
const PREFIX_BYTES = MAGIC.length + HEADER_LENGTH_BYTES;
const SCRYPT = { logN: 15, r: 8, p: 1 } as const;

interface EntryMeta {
	path: string;
	bytes: number;
	sha256: string;
	offset: number;
}

interface BundleHeader {
	formatVersion: number;
	minReaderVersion: number;
	cipher: 0 | 1;
	createdAt: number;
	manifest: BundleManifest;
	entries: EntryMeta[];
	kdf?: { logN: number; r: number; p: number; salt: string; iv: string; authTag: string };
}

export class BundleError extends Error {
	constructor(
		readonly code:
			| "BUNDLE_INVALID"
			| "BUNDLE_PASSWORD_REQUIRED"
			| "BUNDLE_PASSWORD_WRONG"
			| "BUNDLE_VERSION_UNSUPPORTED"
			| "BUNDLE_ENTRY_CORRUPT",
		message: string,
	) {
		super(message);
		this.name = "BundleError";
	}
}

function sha256(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

function buildKey(password: string, salt: Buffer): Buffer {
	// 128 * N * r 字节 ≈ 32MB；Node 默认 maxmem 就是 32MB，不给余量会直接抛 "memory limit exceeded"。
	return scryptSync(password, salt, 32, { N: 1 << SCRYPT.logN, r: SCRYPT.r, p: SCRYPT.p, maxmem: 96 * 1024 * 1024 });
}

/** 归档里固定三条内容：会话头 / 规范日志 / 随行的原生转录。 */
function entriesOf(input: {
	record: ConversationRecord;
	transcripts: readonly BundledTranscript[];
}): { path: string; data: Buffer }[] {
	const { messages, ...head } = input.record;
	return [
		{ path: "conversation.json", data: Buffer.from(JSON.stringify(head, null, 2), "utf8") },
		{
			path: "messages.jsonl",
			data: Buffer.from(messages.map((message) => JSON.stringify(message)).join("\n"), "utf8"),
		},
		...input.transcripts.map((transcript) => ({
			path: `transcripts/${transcript.engine}/${transcript.sessionId}.jsonl`,
			data: Buffer.from(transcript.text, "utf8"),
		})),
	];
}

export function createDefaultBundleCodec(now: () => number = () => Date.now()): BundleCodec {
	return {
		async encode(input) {
			const parts = entriesOf({ record: input.record, transcripts: input.transcripts ?? [] });
			const entries: EntryMeta[] = [];
			let offset = 0;
			for (const part of parts) {
				entries.push({ path: part.path, bytes: part.data.byteLength, sha256: sha256(part.data), offset });
				offset += part.data.byteLength;
			}
			const payload = Buffer.concat(parts.map((part) => part.data));
			const transcripts = input.transcripts ?? [];
			const manifest: BundleManifest = {
				formatVersion: BUNDLE_FORMAT_VERSION,
				minReaderVersion: MIN_READER_VERSION,
				engine: input.record.provenance.engine,
				...(input.record.provenance.driverSessionId ? { sessionId: input.record.provenance.driverSessionId } : {}),
				title: input.record.title,
				scope: input.record.scope,
				cwd: input.record.cwd,
				createdAt: input.record.createdAt,
				updatedAt: input.record.updatedAt,
				messages: input.record.messages.length,
				exportFidelity: transcripts.length > 0 ? "full" : "condensed",
				...input.manifest,
			};

			let body = payload;
			let kdf: BundleHeader["kdf"];
			if (input.password) {
				const salt = randomBytes(16);
				const iv = randomBytes(12);
				const cipher = createCipheriv("aes-256-gcm", buildKey(input.password, salt), iv);
				const sealed = Buffer.concat([cipher.update(payload), cipher.final()]);
				body = sealed;
				kdf = {
					logN: SCRYPT.logN,
					r: SCRYPT.r,
					p: SCRYPT.p,
					salt: salt.toString("base64"),
					iv: iv.toString("base64"),
					authTag: cipher.getAuthTag().toString("base64"),
				};
			}

			const header: BundleHeader = {
				formatVersion: BUNDLE_FORMAT_VERSION,
				minReaderVersion: MIN_READER_VERSION,
				cipher: kdf ? 1 : 0,
				createdAt: now(),
				manifest,
				entries,
				...(kdf ? { kdf } : {}),
			};
			const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
			const lengthBytes = Buffer.alloc(HEADER_LENGTH_BYTES);
			lengthBytes.writeUInt32BE(headerBytes.byteLength, 0);
			return new Uint8Array(Buffer.concat([MAGIC, lengthBytes, headerBytes, body]));
		},

		async decode(bytes, options = {}) {
			const buffer = Buffer.from(bytes);
			if (buffer.byteLength < PREFIX_BYTES || !buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
				throw new BundleError("BUNDLE_INVALID", "not a conversation bundle");
			}
			const headerLength = buffer.readUInt32BE(MAGIC.length);
			const headerEnd = PREFIX_BYTES + headerLength;
			if (headerEnd > buffer.byteLength) throw new BundleError("BUNDLE_INVALID", "truncated bundle header");

			let header: BundleHeader;
			try {
				header = JSON.parse(buffer.subarray(PREFIX_BYTES, headerEnd).toString("utf8")) as BundleHeader;
			} catch {
				throw new BundleError("BUNDLE_INVALID", "unreadable bundle header");
			}
			if (typeof header?.minReaderVersion !== "number")
				throw new BundleError("BUNDLE_INVALID", "missing minReaderVersion");
			if (header.minReaderVersion > BUNDLE_FORMAT_VERSION) {
				throw new BundleError(
					"BUNDLE_VERSION_UNSUPPORTED",
					`bundle needs reader v${header.minReaderVersion}, this build speaks v${BUNDLE_FORMAT_VERSION}`,
				);
			}

			let payload = buffer.subarray(headerEnd);
			if (header.cipher === 1) {
				if (!options.password) throw new BundleError("BUNDLE_PASSWORD_REQUIRED", "bundle is encrypted");
				const kdf = header.kdf;
				if (!kdf) throw new BundleError("BUNDLE_INVALID", "encrypted bundle has no kdf");
				try {
					const decipher = createDecipheriv(
						"aes-256-gcm",
						buildKey(options.password, Buffer.from(kdf.salt, "base64")),
						Buffer.from(kdf.iv, "base64"),
					);
					decipher.setAuthTag(Buffer.from(kdf.authTag, "base64"));
					payload = Buffer.concat([decipher.update(payload), decipher.final()]);
				} catch {
					throw new BundleError("BUNDLE_PASSWORD_WRONG", "wrong password or corrupted payload");
				}
			}

			const files = new Map<string, string>();
			for (const entry of header.entries) {
				const slice = payload.subarray(entry.offset, entry.offset + entry.bytes);
				if (slice.byteLength !== entry.bytes || sha256(slice) !== entry.sha256) {
					throw new BundleError("BUNDLE_ENTRY_CORRUPT", `entry checksum failed: ${entry.path}`);
				}
				files.set(entry.path, slice.toString("utf8"));
			}

			const head = files.get("conversation.json");
			const log = files.get("messages.jsonl");
			if (head === undefined || log === undefined)
				throw new BundleError("BUNDLE_INVALID", "missing conversation.json / messages.jsonl");
			const messages = log
				.split("\n")
				.filter((line) => line.trim().length > 0)
				.map((line) => JSON.parse(line) as ConversationRecord["messages"][number]);
			const record: ConversationRecord = {
				...(JSON.parse(head) as Omit<ConversationRecord, "messages">),
				schemaVersion: SCHEMA_VERSION,
				messages,
			};

			const transcripts: BundledTranscript[] = [];
			for (const [path, text] of files) {
				if (!path.startsWith("transcripts/")) continue;
				const [, engine, name] = path.split("/");
				if (!engine || !name) continue;
				transcripts.push({ engine, sessionId: name.replace(/\.jsonl$/, ""), text });
			}

			return { manifest: header.manifest, record, transcripts } satisfies BundleContents;
		},
	};
}
