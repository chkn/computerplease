import { FsError, type Fs, type FsAttr, type FsDirEntry, type FsFile, type FsOpenFlags, type FsSetAttr } from "unkernel/web";
import { decodeBase64, encodeBase64, type PackageStore, type VNode } from "./package-store";
import { NPM_PREFIX } from "./prefix";

const CHUNK = 1024 * 1024;

type StoreStub = DurableObjectStub<PackageStore>;

/** 9p view of the package store, mounted at NPM_PREFIX. */
export class PackageMount implements Fs {
	#cache = new Map<string, Uint8Array>();
	constructor(private stub: StoreStub) {}

	statfs() {
		// The bytes live in the package Durable Object, not the 128 MiB guest disk.
		return { bsize: 4096, blocks: 8_000_000, bfree: 6_000_000, bavail: 6_000_000, files: 2_000_000, ffree: 1_000_000 };
	}

	async getattr(path: string): Promise<FsAttr> {
		return attr(await this.#must(path));
	}

	async readdir(path: string): Promise<FsDirEntry[]> {
		const entries = await this.#call(() => this.stub.readdir(full(path)));
		return entries.map(entry => ({ name: entry.name, type: entry.kind, ino: entry.ino }));
	}

	async readlink(path: string): Promise<string> {
		return this.#call(() => this.stub.readlink(full(path)));
	}

	async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
		const node = await this.#must(path);
		if (node.kind !== "file" || !node.blob) throw new FsError("EISDIR", path);
		const blob = node.blob;
		let size = node.size;
		if (flags.truncate) {
			const blob = await this.#call(() => this.stub.begin());
			await this.#call(() => this.stub.finish(full(path), blob, node.mode, 0));
			size = 0;
		}
		return {
			read: (offset, length) => this.#read(blob, offset, length, size),
			write: async (offset, data) => {
				await this.#call(() => this.stub.writeRange(blob, offset, encodeBase64(data)));
				size = Math.max(size, offset + data.length);
				this.#cache.clear();
				return data.length;
			},
			getattr: () => Promise.resolve(attr({ ...node, size })),
		};
	}

	async create(path: string, mode: number): Promise<FsFile> {
		const blob = await this.#call(() => this.stub.begin());
		await this.#call(() => this.stub.finish(full(path), blob, mode, 0));
		return this.open(path, { read: true, write: true, truncate: false, append: false });
	}

	async mkdir(path: string, mode: number) {
		await this.#call(() => this.stub.mkdir(full(path), mode));
	}

	async symlink(path: string, target: string) {
		await this.#call(() => this.stub.symlink(full(path), target));
	}

	async remove(path: string, dir: boolean) {
		if (dir) {
			const entries = await this.readdir(path);
			if (entries.length) throw new FsError("ENOTEMPTY", path);
			await this.#call(() => this.stub.unlinkDir(full(path)));
			return;
		}
		await this.#call(() => this.stub.unlink(full(path)));
	}

	async rename(from: string, to: string) {
		await this.#call(() => this.stub.rename(full(from), full(to)));
	}

	async setattr(path: string, next: FsSetAttr) {
		if (next.mode != null) await this.#call(() => this.stub.chmod(full(path), next.mode!));
		if (next.size != null) {
			const node = await this.#must(path);
			if (node.kind === "file" && node.blob && next.size < node.size) {
				await this.#call(() => this.stub.truncate(node.blob!, next.size!));
			}
		}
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
		const encoded = await this.#call(() => this.stub.readChunk(blob, seq));
		const bytes = encoded ? decodeBase64(encoded) : new Uint8Array();
		this.#cache.set(key, bytes);
		if (this.#cache.size > 3) this.#cache.delete(this.#cache.keys().next().value!);
		return bytes;
	}

	async #must(path: string) {
		const node = await this.#call(() => this.stub.stat(full(path)));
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

export function packageStub(env: { PACKAGES: DurableObjectNamespace<PackageStore> }, tenantId: string) {
	return env.PACKAGES.get(env.PACKAGES.idFromName(tenantId));
}
