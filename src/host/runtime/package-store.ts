import { DurableObject } from "cloudflare:workers";
import { NPM_PREFIX } from "./prefix";
import type { Env } from "../../index";

/**
 * Per-tenant npm prefix. Lives in its own Durable Object so a Dynamic Worker
 * can stream package bytes here while the VM object is blocked in the host
 * command that started that worker. The guest sees the same tree through 9p
 * (mount.ts). Hard links share a blob id; that is what `npm install -g`'s
 * postinstall uses to place a large native bin without copying it.
 */
const CHUNK = 1024 * 1024;

export interface VNode {
	path: string;
	kind: "file" | "dir" | "symlink";
	mode: number;
	size: number;
	ino: number;
	blob: string | null;
	target: string | null;
	nlink: number;
	uid: number;
	gid: number;
	mtime: number;
}

interface NodeRow {
	path: string;
	kind: "file" | "dir" | "symlink";
	mode: number;
	size: number;
	ino: number;
	blob: string | null;
	target: string | null;
	uid: number;
	gid: number;
	mtime: number;
}

function fail(code: string, message: string): never {
	throw new Error(`${code}: ${message}`);
}

export function encodeBase64(bytes: Uint8Array): string {
	let out = "";
	const step = 0x8000;
	for (let i = 0; i < bytes.length; i += step) {
		out += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
	}
	return btoa(out);
}

export function decodeBase64(value: string): Uint8Array {
	const raw = atob(value);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

export class PackageStore extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS vmeta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS vnodes (
			path TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			mode INTEGER NOT NULL,
			size INTEGER NOT NULL,
			ino INTEGER NOT NULL,
			blob TEXT,
			target TEXT,
			uid INTEGER NOT NULL,
			gid INTEGER NOT NULL,
			mtime INTEGER NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS vchunks (
			blob TEXT NOT NULL,
			seq INTEGER NOT NULL,
			data BLOB NOT NULL,
			PRIMARY KEY (blob, seq)
		)`);
		sql.exec(`CREATE INDEX IF NOT EXISTS vchunks_blob ON vchunks (blob)`);
		if (!this.#row(NPM_PREFIX)) this.#insertDir(NPM_PREFIX, 0o755);
		for (const dir of [`${NPM_PREFIX}/bin`, `${NPM_PREFIX}/lib`, `${NPM_PREFIX}/lib/node_modules`]) {
			if (!this.#row(dir)) this.#insertDir(dir, 0o755);
		}
	}

	stat(path: string): VNode | null {
		const row = this.#row(norm(path));
		return row ? this.#node(row) : null;
	}

	readdir(path: string): { name: string; kind: VNode["kind"]; ino: number }[] {
		const dir = norm(path);
		const row = this.#row(dir);
		if (!row) fail("ENOENT", dir);
		if (row.kind !== "dir") fail("ENOTDIR", dir);
		const prefix = dir === "/" ? "/" : `${dir}/`;
		const out: { name: string; kind: VNode["kind"]; ino: number }[] = [];
		for (const child of this.ctx.storage.sql.exec<NodeRow>("SELECT * FROM vnodes").toArray()) {
			if (child.path === dir || !child.path.startsWith(prefix)) continue;
			const name = child.path.slice(prefix.length);
			if (name.includes("/")) continue;
			out.push({ name, kind: child.kind, ino: child.ino });
		}
		out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		return out;
	}

	/** Every node at `prefix` or under it. Metadata only. */
	list(prefix: string): VNode[] {
		const root = norm(prefix);
		const out: VNode[] = [];
		for (const row of this.ctx.storage.sql.exec<NodeRow>("SELECT * FROM vnodes").toArray()) {
			if (row.path === root || row.path.startsWith(`${root}/`)) out.push(this.#node(row));
		}
		return out;
	}

	/**
	 * File contents under `prefix` whose size is <= maxFile, stopping after
	 * maxTotal bytes. Large blobs (native binaries) stay out of this response.
	 */
	readSmall(prefix: string, maxFile: number, maxTotal: number): { path: string; base64: string }[] {
		const root = norm(prefix);
		const out: { path: string; base64: string }[] = [];
		let total = 0;
		for (const row of this.ctx.storage.sql.exec<NodeRow>("SELECT * FROM vnodes WHERE kind = 'file'").toArray()) {
			if (row.path !== root && !row.path.startsWith(`${root}/`)) continue;
			if (!row.blob || row.size > maxFile || row.size + total > maxTotal) continue;
			out.push({ path: row.path, base64: encodeBase64(this.#readBlob(row.blob, 0, row.size)) });
			total += row.size;
		}
		return out;
	}

	/** One chunk of a blob (1 MiB, the last chunk may be short). Empty string if absent. */
	readChunk(blob: string, seq: number): string {
		const row = this.ctx.storage.sql.exec<{ data: ArrayBuffer }>(
			"SELECT data FROM vchunks WHERE blob = ? AND seq = ?", blob, seq,
		).toArray()[0];
		if (!row) return "";
		return encodeBase64(new Uint8Array(row.data));
	}

	begin(): string {
		return crypto.randomUUID();
	}

	writeChunk(blob: string, seq: number, base64: string) {
		const data = decodeBase64(base64);
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO vchunks (blob, seq, data) VALUES (?, ?, ?)",
			blob, seq, data,
		);
	}

	finish(path: string, blob: string, mode: number, size: number) {
		const full = norm(path);
		this.#mkdirParents(full);
		const prev = this.#row(full);
		if (prev?.kind === "dir") fail("EISDIR", full);
		const ino = prev?.ino ?? this.#allocIno();
		const now = Date.now();
		this.ctx.storage.sql.exec("DELETE FROM vnodes WHERE path = ?", full);
		this.ctx.storage.sql.exec(
			"INSERT INTO vnodes (path, kind, mode, size, ino, blob, target, uid, gid, mtime) VALUES (?, 'file', ?, ?, ?, ?, NULL, 1000, 1000, ?)",
			full, mode & 0o777, size, ino, blob, now,
		);
		if (prev?.blob && prev.blob !== blob) this.#dropBlob(prev.blob);
	}

	link(from: string, to: string) {
		const src = this.#row(norm(from));
		if (!src || src.kind !== "file" || !src.blob) fail("ENOENT", from);
		const dest = norm(to);
		if (this.#row(dest)) fail("EEXIST", dest);
		this.#mkdirParents(dest);
		this.ctx.storage.sql.exec(
			"INSERT INTO vnodes (path, kind, mode, size, ino, blob, target, uid, gid, mtime) VALUES (?, 'file', ?, ?, ?, ?, NULL, ?, ?, ?)",
			dest, src.mode, src.size, src.ino, src.blob, src.uid, src.gid, src.mtime,
		);
	}

	symlink(path: string, target: string) {
		const dest = norm(path);
		if (this.#row(dest)) fail("EEXIST", dest);
		this.#mkdirParents(dest);
		this.ctx.storage.sql.exec(
			"INSERT INTO vnodes (path, kind, mode, size, ino, blob, target, uid, gid, mtime) VALUES (?, 'symlink', 511, ?, ?, NULL, ?, 1000, 1000, ?)",
			dest, target.length, this.#allocIno(), target, Date.now(),
		);
	}

	unlink(path: string) {
		const full = norm(path);
		const row = this.#row(full);
		if (!row) fail("ENOENT", full);
		if (row.kind === "dir") fail("EISDIR", full);
		this.ctx.storage.sql.exec("DELETE FROM vnodes WHERE path = ?", full);
		if (row.blob) this.#dropBlob(row.blob);
	}

	unlinkDir(path: string) {
		const full = norm(path);
		const row = this.#row(full);
		if (!row) fail("ENOENT", full);
		if (row.kind !== "dir") fail("ENOTDIR", full);
		if (full === NPM_PREFIX) fail("EBUSY", full);
		this.ctx.storage.sql.exec("DELETE FROM vnodes WHERE path = ?", full);
	}

	truncate(blob: string, size: number) {
		if (size <= 0) this.ctx.storage.sql.exec("DELETE FROM vchunks WHERE blob = ?", blob);
		else {
			const last = Math.floor((size - 1) / CHUNK);
			this.ctx.storage.sql.exec("DELETE FROM vchunks WHERE blob = ? AND seq > ?", blob, last);
			const row = this.ctx.storage.sql.exec<{ data: ArrayBuffer }>(
				"SELECT data FROM vchunks WHERE blob = ? AND seq = ?", blob, last,
			).toArray()[0];
			const keep = size - last * CHUNK;
			if (row && row.data.byteLength > keep) {
				this.ctx.storage.sql.exec(
					"UPDATE vchunks SET data = ? WHERE blob = ? AND seq = ?",
					new Uint8Array(row.data).subarray(0, keep), blob, last,
				);
			}
		}
		this.ctx.storage.sql.exec("UPDATE vnodes SET size = ?, mtime = ? WHERE blob = ?", Math.max(0, size), Date.now(), blob);
	}

	mkdir(path: string, mode = 0o755) {
		const full = norm(path);
		const row = this.#row(full);
		if (row) {
			if (row.kind === "dir") return;
			fail("EEXIST", full);
		}
		this.#mkdirParents(full);
		this.#insertDir(full, mode);
	}

	chmod(path: string, mode: number) {
		const full = norm(path);
		if (!this.#row(full)) fail("ENOENT", full);
		this.ctx.storage.sql.exec("UPDATE vnodes SET mode = ?, mtime = ? WHERE path = ?", mode & 0o777, Date.now(), full);
	}

	rename(from: string, to: string) {
		const src = norm(from);
		const dest = norm(to);
		const row = this.#row(src);
		if (!row) fail("ENOENT", src);
		if (this.#row(dest)) this.unlink(dest);
		this.#mkdirParents(dest);
		this.ctx.storage.sql.exec("UPDATE vnodes SET path = ? WHERE path = ?", dest, src);
		if (row.kind === "dir") {
			const prefix = `${src}/`;
			for (const child of this.ctx.storage.sql.exec<{ path: string }>("SELECT path FROM vnodes").toArray()) {
				if (child.path.startsWith(prefix)) {
					this.ctx.storage.sql.exec("UPDATE vnodes SET path = ? WHERE path = ?", dest + child.path.slice(src.length), child.path);
				}
			}
		}
	}

	readlink(path: string): string {
		const row = this.#row(norm(path));
		if (!row) fail("ENOENT", path);
		if (row.kind !== "symlink" || row.target == null) fail("EINVAL", path);
		return row.target;
	}

	/** Patch a blob in place and update the size of every vnode that points at it. */
	writeRange(blob: string, offset: number, base64: string) {
		const data = decodeBase64(base64);
		const end = offset + data.length;
		let cursor = 0;
		while (cursor < data.length) {
			const at = offset + cursor;
			const seq = Math.floor(at / CHUNK);
			const start = seq * CHUNK;
			const existing = this.ctx.storage.sql.exec<{ data: ArrayBuffer }>(
				"SELECT data FROM vchunks WHERE blob = ? AND seq = ?", blob, seq,
			).toArray()[0];
			const chunk = existing ? new Uint8Array(existing.data) : new Uint8Array(0);
			const nextLen = Math.max(chunk.length, at - start + (data.length - cursor));
			const merged = new Uint8Array(Math.min(CHUNK, nextLen));
			merged.set(chunk.subarray(0, merged.length));
			const take = Math.min(data.length - cursor, merged.length - (at - start));
			merged.set(data.subarray(cursor, cursor + take), at - start);
			this.ctx.storage.sql.exec(
				"INSERT OR REPLACE INTO vchunks (blob, seq, data) VALUES (?, ?, ?)",
				blob, seq, merged,
			);
			cursor += take;
		}
		this.ctx.storage.sql.exec(
			"UPDATE vnodes SET size = MAX(size, ?), mtime = ? WHERE blob = ?",
			end, Date.now(), blob,
		);
	}

	wipe() {
		this.ctx.storage.sql.exec("DELETE FROM vchunks");
		this.ctx.storage.sql.exec("DELETE FROM vnodes");
		this.ctx.storage.sql.exec("DELETE FROM vmeta");
	}

	#readBlob(blob: string, offset: number, length: number): Uint8Array {
		if (length <= 0) return new Uint8Array();
		const out = new Uint8Array(length);
		let filled = 0;
		let at = offset;
		while (filled < length) {
			const seq = Math.floor(at / CHUNK);
			const row = this.ctx.storage.sql.exec<{ data: ArrayBuffer }>(
				"SELECT data FROM vchunks WHERE blob = ? AND seq = ?", blob, seq,
			).toArray()[0];
			if (!row) break;
			const chunk = new Uint8Array(row.data);
			const start = at - seq * CHUNK;
			const take = Math.min(chunk.length - start, length - filled);
			if (take <= 0) break;
			out.set(chunk.subarray(start, start + take), filled);
			filled += take;
			at += take;
		}
		return filled === length ? out : out.subarray(0, filled);
	}

	#node(row: NodeRow): VNode {
		const nlink = row.kind === "file"
			? this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM vnodes WHERE ino = ?", row.ino).one().n
			: row.kind === "dir" ? 2 : 1;
		return {
			path: row.path,
			kind: row.kind,
			mode: row.mode,
			size: row.size,
			ino: row.ino,
			blob: row.blob,
			target: row.target,
			nlink,
			uid: row.uid,
			gid: row.gid,
			mtime: row.mtime,
		};
	}

	#row(path: string): NodeRow | undefined {
		return this.ctx.storage.sql.exec<NodeRow>("SELECT * FROM vnodes WHERE path = ?", path).toArray()[0];
	}

	#allocIno(): number {
		const row = this.ctx.storage.sql.exec<{ value: number }>("SELECT value FROM vmeta WHERE key = 'ino'").toArray()[0];
		const next = (row?.value ?? 1) + 1;
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO vmeta (key, value) VALUES ('ino', ?)", next);
		return next;
	}

	#insertDir(path: string, mode: number) {
		this.ctx.storage.sql.exec(
			"INSERT INTO vnodes (path, kind, mode, size, ino, blob, target, uid, gid, mtime) VALUES (?, 'dir', ?, 0, ?, NULL, NULL, 1000, 1000, ?)",
			path, mode & 0o777, this.#allocIno(), Date.now(),
		);
	}

	#mkdirParents(file: string) {
		const parts = file.split("/").filter(Boolean);
		parts.pop();
		let acc = "";
		for (const part of parts) {
			acc += `/${part}`;
			if (!this.#row(acc)) this.#insertDir(acc, 0o755);
		}
	}

	#dropBlob(blob: string) {
		const n = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM vnodes WHERE blob = ?", blob).one().n;
		if (n === 0) this.ctx.storage.sql.exec("DELETE FROM vchunks WHERE blob = ?", blob);
	}
}

export function norm(path: string): string {
	if (!path.startsWith("/")) fail("EINVAL", path);
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}
