import { CHUNK, readChunkBytes, stat } from "./r2fs";
import {
	decodeModule, keepModule, mainKeys, moduleKey, rewriteBunModule, walkBunGraph,
	type ByteSource, type ClaudeManifest, type ClaudeModule,
} from "./bunfs-graph";

export {
	claudeLauncher, claudePrelude, cryptoShim, fsPromisesShim, fsShim, isClaudeVersionArgs, moduleKey, parseBunGraph, retargetNodeBuiltins, rewriteBunModule, tlsShim, wsShim,
	selectClaudeModules, sourcesToModules, walkBunGraph, workerModuleName,
} from "./bunfs-graph";
export type { BunGraph, BunModule, ByteSource, ClaudeManifest, ClaudeModule } from "./bunfs-graph";

/** JSON manifest of the linked Claude Code module graph. */
const MANIFEST_KEY = "pkg/claude/manifest.json";
const MOD_PREFIX = "pkg/claude/mod/";
const ELF_PATH = "/home/user/.local/lib/node_modules/@anthropic-ai/claude-code-linux-arm64-musl/claude";

class R2Blob implements ByteSource {
	#cache = new Map<number, Uint8Array>();
	bucket: R2Bucket;
	blob: string;
	size: number;
	constructor(bucket: R2Bucket, blob: string, size: number) {
		this.bucket = bucket;
		this.blob = blob;
		this.size = size;
	}

	async read(offset: number, length: number) {
		const out = new Uint8Array(length);
		let filled = 0;
		while (filled < length) {
			const pos = offset + filled;
			const seq = Math.floor(pos / CHUNK);
			let chunk = this.#cache.get(seq);
			if (!chunk) {
				chunk = await readChunkBytes(this.bucket, this.blob, seq);
				this.#cache.set(seq, chunk);
				if (this.#cache.size > 4) this.#cache.delete(this.#cache.keys().next().value!);
			}
			const local = pos - seq * CHUNK;
			const take = Math.min(chunk.length - local, length - filled);
			if (take <= 0) break;
			out.set(chunk.subarray(local, local + take), filled);
			filled += take;
		}
		return filled === length ? out : out.subarray(0, filled);
	}
}

function modObjectKey(key: string) {
	return MOD_PREFIX + encodeURIComponent(key);
}

/** Name every JS module in the installed musl binary and store the rewritten graph. */
export async function indexClaudeGraph(bucket: R2Bucket, log?: (line: string) => Promise<void>): Promise<string> {
	const node = await stat(bucket, ELF_PATH);
	if (!node?.blob || node.size < 1_000_000) return "";
	const previous = await readClaudeManifest(bucket);
	if (previous?.blob === node.blob) return `claude: module graph already linked (${previous.modules.length} modules)\n`;
	await log?.("claude: reading the Bun module table\n");
	const modules: ClaudeModule[] = [];
	let entry = "";
	let mains: string[] = [];
	let kept = 0;
	await walkBunGraph(new R2Blob(bucket, node.blob, node.size), async (file, index, entryIndex) => {
		const isEntry = index === entryIndex;
		if (isEntry) {
			entry = moduleKey(file.name) || "";
			if (!entry) throw new Error("claude: Bun entry path is not under /$bunfs/root");
		}
		if (!isEntry && !keepModule(file, "")) return;
		const key = moduleKey(file.name);
		if (!key) return;
		const text = decodeModule(file.contents, file.encoding);
		const rewritten = rewriteBunModule(text, isEntry);
		if (isEntry) mains = mainKeys(text);
		await bucket.put(modObjectKey(key), rewritten.code);
		modules.push({ key, bytes: rewritten.code.length, imports: rewritten.imports, dynamic: rewritten.dynamic });
		kept++;
		if (log && kept % 1000 === 0) await log(`claude: linked ${kept} modules\n`);
	});
	if (!entry) throw new Error("claude: Bun graph has no entry point");
	const manifest: ClaudeManifest = { version: 1, blob: node.blob, entry, mains, modules };
	await bucket.put(MANIFEST_KEY, JSON.stringify(manifest));
	return `claude: linked ${modules.length} Bun modules into the shared package store\n`;
}

export async function readClaudeManifest(bucket: R2Bucket): Promise<ClaudeManifest | null> {
	const object = await bucket.get(MANIFEST_KEY);
	if (!object) return null;
	const manifest = await object.json<ClaudeManifest>();
	if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.modules)) return null;
	return manifest;
}

export async function readClaudeSources(bucket: R2Bucket, names: string[]) {
	const out: { name: string; text: string }[] = [];
	let bytes = 0;
	for (const name of names) {
		const key = moduleKey(name);
		if (!key) continue;
		const object = await bucket.get(modObjectKey(key));
		if (!object) continue;
		const text = await object.text();
		if (out.length && bytes + text.length > 1_500_000) break;
		out.push({ name: key, text });
		bytes += text.length;
	}
	return out;
}
