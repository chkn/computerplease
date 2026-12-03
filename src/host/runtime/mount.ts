import { FsError, type Fs, type FsAttr, type FsDirEntry, type FsFile, type FsOpenFlags, type FsSetAttr } from "unkernel/web";
import { NPM_PREFIX } from "./prefix";
import { CHUNK, chmod, ensureLayout, finish, mkdir, readChunkBytes, readdir, readlink, stat, symlink, unlink, unlinkDir, type VNode } from "./r2fs";

/** 9p view of the shared R2 package store, mounted at NPM_PREFIX. */
export class PackageMount implements Fs {
	#cache = new Map<string, Uint8Array>();
	constructor(private bucket: R2Bucket) {}

	statfs() {
		return { bsize: 4096, blocks: 8_000_000, bfree: 6_000_000, bavail: 6_000_000, files: 2_000_000, ffree: 1_000_000 };
	}

	async getattr(path: string): Promise<FsAttr> {
		return attr(await this.#must(path));
	}

	async readdir(path: string): Promise<FsDirEntry[]> {
		const entries = await this.#call(() => readdir(this.bucket, full(path)));
		return entries.map(entry => ({ name: entry.name, type: entry.kind, ino: entry.ino }));
	}

	async readlink(path: string): Promise<string> {
		return this.#call(() => readlink(this.bucket, full(path)));
	}

	async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
		const node = await this.#must(path);
		if (node.kind !== "file" || !node.blob) throw new FsError("EISDIR", path);
		const blob = node.blob;
		let size = node.size;
		if (flags.truncate) {
			const id = crypto.randomUUID();
			await this.#call(() => finish(this.bucket, full(path), id, node.mode, 0));
			size = 0;
		}
		return {
			read: (offset, length) => this.#read(blob, offset, length, size),
			getattr: () => Promise.resolve(attr({ ...node, size })),
		};
	}

	async create(path: string, mode: number): Promise<FsFile> {
		const id = crypto.randomUUID();
		await this.#call(() => finish(this.bucket, full(path), id, mode, 0));
		return this.open(path, { read: true, write: true, truncate: false, append: false });
	}

	async mkdir(path: string, mode: number) {
		await this.#call(() => mkdir(this.bucket, full(path), mode));
	}

	async symlink(path: string, target: string) {
		await this.#call(() => symlink(this.bucket, full(path), target));
	}

	async remove(path: string, dir: boolean) {
		if (dir) {
			const entries = await this.readdir(path);
			if (entries.length) throw new FsError("ENOTEMPTY", path);
			await this.#call(() => unlinkDir(this.bucket, full(path)));
			return;
		}
		await this.#call(() => unlink(this.bucket, full(path)));
	}

	async rename() {
		throw new FsError("EPERM", "rename");
	}

	async setattr(path: string, next: FsSetAttr) {
		if (next.mode != null) await this.#call(() => chmod(this.bucket, full(path), next.mode!));
	}

	async #read(blob: string, offset: number, length: number, size: number) {
		if (offset >= size || length <= 0) return new Uint8Array();
		const n = Math.min(length, size - offset);
		const out = new Uint8Array(n);
		let filled = 0;
		while (filled < n) {
			const at = offset + filled;
			const seq = Math.floor(at / CHUNK);
			const chunk = await this.#chunk(blob, seq);
			if (!chunk.length) break;
			const start = at - seq * CHUNK;
			const take = Math.min(chunk.length - start, n - filled);
			if (take <= 0) break;
			out.set(chunk.subarray(start, start + take), filled);
			filled += take;
		}
		return filled === n ? out : out.subarray(0, filled);
	}

	async #chunk(blob: string, seq: number) {
		const key = `${blob}:${seq}`;
		const hit = this.#cache.get(key);
		if (hit) return hit;
		const bytes = await this.#call(() => readChunkBytes(this.bucket, blob, seq));
		this.#cache.set(key, bytes);
		if (this.#cache.size > 3) this.#cache.delete(this.#cache.keys().next().value!);
		return bytes;
	}

	async #must(path: string) {
		const node = await this.#call(() => stat(this.bucket, full(path)));
		if (!node) throw new FsError("ENOENT", path);
		return node;
	}

	async #call<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const match = /(?:^|\b)([A-Z]{2,12}):/.exec(message);
			if (match) throw new FsError(match[1], message);
			throw error;
		}
	}
}

export async function preparePackageMount(bucket: R2Bucket) {
	await ensureLayout(bucket);
	return new PackageMount(bucket);
}

function full(mountPath: string) {
	if (!mountPath || mountPath === "/") return NPM_PREFIX;
	return NPM_PREFIX + (mountPath.startsWith("/") ? mountPath : `/${mountPath}`);
}

function attr(node: VNode): FsAttr {
	return {
		type: node.kind,
		mode: node.mode,
		size: node.kind === "symlink" ? (node.target?.length ?? node.size) : node.size,
		uid: node.uid,
		gid: node.gid,
		nlink: node.nlink,
		ino: node.ino,
		mtimeMs: node.mtime,
		atimeMs: node.mtime,
		ctimeMs: node.mtime,
		version: node.mtime,
	};
}
