import { NPM_PREFIX } from "./prefix";

/**
 * One R2 bucket shared by every VM. npm install -g writes the tree once;
 * each guest 9p-mounts the same prefix read-only at ~/.local. Hard links
 * are two metadata objects that name the same blob.
 */
export const CHUNK = 1024 * 1024;
const META = "pkg/meta/";
const BLOB = "pkg/blob/";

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

function fail(code: string, message: string): never {
	throw new Error(`${code}: ${message}`);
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

function metaKey(path: string) {
	return META + encodeURIComponent(norm(path));
}

function blobKey(blob: string, seq: number) {
	return `${BLOB}${blob}/${seq}`;
}

async function readMeta(bucket: R2Bucket, path: string): Promise<VNode | null> {
	const object = await bucket.get(metaKey(path));
	if (!object) return null;
	return object.json<VNode>();
}

async function writeMeta(bucket: R2Bucket, node: VNode) {
	await bucket.put(metaKey(node.path), JSON.stringify(node), {
		httpMetadata: { contentType: "application/json" },
	});
}

export async function ensureLayout(bucket: R2Bucket) {
	for (const path of [NPM_PREFIX, `${NPM_PREFIX}/bin`, `${NPM_PREFIX}/lib`, `${NPM_PREFIX}/lib/node_modules`]) {
		if (!await readMeta(bucket, path)) await insertDir(bucket, path, 0o755);
	}
}

async function allocIno(bucket: R2Bucket) {
	const current = await bucket.get("pkg/ino");
	const next = (current ? Number(await current.text()) : 1) + 1;
	await bucket.put("pkg/ino", String(next));
	return next;
}

async function insertDir(bucket: R2Bucket, path: string, mode: number) {
	const node: VNode = {
		path: norm(path), kind: "dir", mode: mode & 0o777, size: 0, ino: await allocIno(bucket),
		blob: null, target: null, nlink: 2, uid: 1000, gid: 1000, mtime: Date.now(),
	};
	await writeMeta(bucket, node);
}

async function mkdirParents(bucket: R2Bucket, file: string) {
	const parts = norm(file).split("/").filter(Boolean);
	parts.pop();
	let acc = "";
	for (const part of parts) {
		acc += `/${part}`;
		if (!await readMeta(bucket, acc)) await insertDir(bucket, acc, 0o755);
	}
}

export async function listAll(bucket: R2Bucket): Promise<VNode[]> {
	const out: VNode[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: META, cursor, limit: 1000 });
		for (const object of page.objects) {
			const body = await bucket.get(object.key);
			if (body) out.push(await body.json<VNode>());
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out;
}

async function dropBlobIfUnused(bucket: R2Bucket, blob: string | null, size: number, except?: string) {
	if (!blob) return;
	const metas = await listAll(bucket);
	if (metas.some(node => node.blob === blob && node.path !== except)) return;
	const count = Math.ceil(size / CHUNK);
	await Promise.all(Array.from({ length: count }, (_, seq) => bucket.delete(blobKey(blob, seq))));
}

export async function stat(bucket: R2Bucket, path: string) {
	return readMeta(bucket, norm(path));
}

export async function readdir(bucket: R2Bucket, path: string) {
	const dir = norm(path);
	const row = await readMeta(bucket, dir);
	if (!row) fail("ENOENT", dir);
	if (row.kind !== "dir") fail("ENOTDIR", dir);
	const prefix = `${dir}/`;
	const entries: { name: string; kind: VNode["kind"]; ino: number }[] = [];
	for (const node of await listAll(bucket)) {
		if (!node.path.startsWith(prefix)) continue;
		const name = node.path.slice(prefix.length);
		if (!name || name.includes("/")) continue;
		entries.push({ name, kind: node.kind, ino: node.ino });
	}
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return entries;
}

export async function list(bucket: R2Bucket, prefix: string) {
	const root = norm(prefix);
	return (await listAll(bucket)).filter(node => node.path === root || node.path.startsWith(`${root}/`));
}

export async function readChunkBytes(bucket: R2Bucket, blob: string, seq: number) {
	const object = await bucket.get(blobKey(blob, seq));
	if (!object) return new Uint8Array();
	return new Uint8Array(await object.arrayBuffer());
}

export async function readSmall(bucket: R2Bucket, prefix: string, maxFile: number, maxTotal: number) {
	const root = norm(prefix);
	const out: { path: string; base64: string }[] = [];
	let total = 0;
	for (const node of await list(bucket, root)) {
		if (node.kind !== "file" || !node.blob || node.size > maxFile || total + node.size > maxTotal) continue;
		const bytes = await readFileBytes(bucket, node);
		out.push({ path: node.path, base64: encodeBase64(bytes) });
		total += bytes.length;
	}
	return out;
}

async function readFileBytes(bucket: R2Bucket, node: VNode) {
	if (!node.blob || node.size <= 0) return new Uint8Array();
	const out = new Uint8Array(node.size);
	let filled = 0;
	const count = Math.ceil(node.size / CHUNK);
	for (let seq = 0; seq < count && filled < node.size; seq++) {
		const chunk = await readChunkBytes(bucket, node.blob, seq);
		const take = Math.min(chunk.length, node.size - filled);
		out.set(chunk.subarray(0, take), filled);
		filled += take;
	}
	return filled === node.size ? out : out.subarray(0, filled);
}

export async function readText(bucket: R2Bucket, path: string) {
	const node = await readMeta(bucket, norm(path));
	if (!node || node.kind !== "file") return null;
	if (node.size > 32 * 1024 * 1024) fail("EFBIG", path);
	return new TextDecoder().decode(await readFileBytes(bucket, node));
}

export async function mkdir(bucket: R2Bucket, path: string, mode = 0o755) {
	await ensureLayout(bucket);
	const full = norm(path);
	const row = await readMeta(bucket, full);
	if (row) {
		if (row.kind === "dir") return;
		fail("EEXIST", full);
	}
	await mkdirParents(bucket, full);
	await insertDir(bucket, full, mode);
}

export async function begin() {
	return crypto.randomUUID();
}

export async function writeChunk(bucket: R2Bucket, blob: string, seq: number, base64: string) {
	await bucket.put(blobKey(blob, seq), decodeBase64(base64));
}

export async function finish(bucket: R2Bucket, path: string, blob: string, mode: number, size: number) {
	await ensureLayout(bucket);
	const full = norm(path);
	await mkdirParents(bucket, full);
	const prev = await readMeta(bucket, full);
	if (prev?.kind === "dir") fail("EISDIR", full);
	const node: VNode = {
		path: full, kind: "file", mode: mode & 0o777, size, ino: prev?.ino ?? await allocIno(bucket),
		blob, target: null, nlink: 1, uid: 1000, gid: 1000, mtime: Date.now(),
	};
	await writeMeta(bucket, node);
	if (prev?.blob && prev.blob !== blob) await dropBlobIfUnused(bucket, prev.blob, prev.size, full);
}

export async function link(bucket: R2Bucket, from: string, to: string) {
	const src = await readMeta(bucket, norm(from));
	if (!src || src.kind !== "file" || !src.blob) fail("ENOENT", from);
	const dest = norm(to);
	if (await readMeta(bucket, dest)) fail("EEXIST", dest);
	await mkdirParents(bucket, dest);
	await writeMeta(bucket, { ...src, path: dest, nlink: src.nlink + 1 });
}

export async function symlink(bucket: R2Bucket, path: string, target: string) {
	const dest = norm(path);
	if (await readMeta(bucket, dest)) fail("EEXIST", dest);
	await mkdirParents(bucket, dest);
	await writeMeta(bucket, {
		path: dest, kind: "symlink", mode: 0o777, size: target.length, ino: await allocIno(bucket),
		blob: null, target, nlink: 1, uid: 1000, gid: 1000, mtime: Date.now(),
	});
}

export async function unlink(bucket: R2Bucket, path: string) {
	const full = norm(path);
	const row = await readMeta(bucket, full);
	if (!row) fail("ENOENT", full);
	if (row.kind === "dir") fail("EISDIR", full);
	await bucket.delete(metaKey(full));
	await dropBlobIfUnused(bucket, row.blob, row.size, full);
}

export async function unlinkDir(bucket: R2Bucket, path: string) {
	const full = norm(path);
	const row = await readMeta(bucket, full);
	if (!row) fail("ENOENT", full);
	if (row.kind !== "dir") fail("ENOTDIR", full);
	if (full === NPM_PREFIX) fail("EBUSY", full);
	await bucket.delete(metaKey(full));
}

export async function chmod(bucket: R2Bucket, path: string, mode: number) {
	const row = await readMeta(bucket, norm(path));
	if (!row) fail("ENOENT", path);
	row.mode = mode & 0o777;
	row.mtime = Date.now();
	await writeMeta(bucket, row);
}

export async function readlink(bucket: R2Bucket, path: string) {
	const row = await readMeta(bucket, norm(path));
	if (!row) fail("ENOENT", path);
	if (row.kind !== "symlink" || row.target == null) fail("EINVAL", path);
	return row.target;
}

export async function writeText(bucket: R2Bucket, path: string, text: string, mode = 0o644) {
	const bytes = new TextEncoder().encode(text);
	const blob = await begin();
	for (let offset = 0, seq = 0; offset < bytes.length || seq === 0; offset += CHUNK, seq++) {
		const slice = bytes.subarray(offset, offset + CHUNK);
		if (!slice.length && seq > 0) break;
		await bucket.put(blobKey(blob, seq), slice);
		if (!slice.length) break;
	}
	await finish(bucket, path, blob, mode, bytes.length);
}

export async function dispatch(bucket: R2Bucket, op: string, payload: Record<string, unknown> = {}) {
	switch (op) {
		case "mkdir": return mkdir(bucket, String(payload.path), Number(payload.mode ?? 0o755));
		case "unlink": return unlink(bucket, String(payload.path));
		case "unlinkDir": return unlinkDir(bucket, String(payload.path));
		case "symlink": return symlink(bucket, String(payload.path), String(payload.target ?? ""));
		case "link": return link(bucket, String(payload.from), String(payload.to));
		case "begin": return begin();
		case "writeChunk": return writeChunk(bucket, String(payload.blob), Number(payload.seq), String(payload.base64 ?? ""));
		case "finish": return finish(bucket, String(payload.path), String(payload.blob), Number(payload.mode ?? 0o644), Number(payload.size ?? 0));
		case "list": return list(bucket, String(payload.prefix));
		case "readSmall": return readSmall(bucket, String(payload.prefix), Number(payload.maxFile), Number(payload.maxTotal));
		case "chmod": return chmod(bucket, String(payload.path), Number(payload.mode));
		case "stat": return stat(bucket, String(payload.path));
		case "readChunk": return encodeBase64(await readChunkBytes(bucket, String(payload.blob), Number(payload.seq)));
		default: fail("EINVAL", op);
	}
}
