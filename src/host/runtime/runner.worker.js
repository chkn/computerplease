// Dynamic Worker for the guest `npm` and `node` commands.
// The guest is Alpine aarch64 musl. Scripts see that platform even though
// this isolate is the Workers runtime: install scripts pick the guest's
// native package, and the bytes are stored for the guest to exec over 9p.
import path from "node:path";
import { Buffer } from "node:buffer";

const posix = path.posix;
const GUEST = { os: "linux", cpu: "arm64", libc: "musl" };
const NODE_VERSION = "24.23.0";
const SMALL_FILE = 1024 * 1024;
const SMALL_TOTAL = 32 * 1024 * 1024;
const CHUNK = 1024 * 1024;

export function matchList(list, value) {
	if (!list || !list.length) return true;
	let sawPositive = false;
	let matched = false;
	for (const item of list) {
		if (String(item).startsWith("!")) {
			if (item.slice(1) === value) return false;
		} else {
			sawPositive = true;
			if (item === value) matched = true;
		}
	}
	return sawPositive ? matched : true;
}

export function platformOk(meta, guest = GUEST) {
	return matchList(meta?.os, guest.os) && matchList(meta?.cpu, guest.cpu) && matchList(meta?.libc, guest.libc);
}

function parseNum(version) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version || "");
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function cmpNum(a, b) {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
	return 0;
}

export function satisfies(version, spec) {
	const raw = String(spec || "").trim();
	if (!raw || raw === "*" || raw === "latest" || raw === "x") return true;
	const actual = parseNum(version);
	if (!actual) return version === raw;
	const op = raw.match(/^(>=|<=|\^|~|=)?\s*v?(\d+)\.(\d+)\.(\d+)/);
	if (!op) return version === raw;
	const want = [Number(op[2]), Number(op[3]), Number(op[4])];
	const cmp = cmpNum(actual, want);
	if (op[1] === "^") return actual[0] === want[0] && cmp >= 0;
	if (op[1] === "~") return actual[0] === want[0] && actual[1] === want[1] && cmp >= 0;
	if (op[1] === ">=") return cmp >= 0;
	if (op[1] === "<=") return cmp <= 0;
	return cmp === 0 && version.startsWith(`${want[0]}.${want[1]}.${want[2]}`);
}

export function pickVersion(pack, spec) {
	const raw = String(spec || "").trim();
	const tags = pack["dist-tags"] || {};
	if (!raw || raw === "*" || raw === "latest") return tags.latest;
	if (tags[raw]) return tags[raw];
	if (pack.versions?.[raw]) return raw;
	const matches = Object.keys(pack.versions || {}).filter(version => satisfies(version, raw));
	if (!matches.length) return undefined;
	matches.sort((a, b) => cmpNum(parseNum(a), parseNum(b)));
	return matches[matches.length - 1];
}

/** `name@version`, `@scope/name@version`, or a bare name. */
export function parseSpec(spec) {
	const text = String(spec).trim();
	if (text.startsWith("@")) {
		const slash = text.indexOf("/");
		if (slash < 0) throw new Error(`invalid package spec ${text}`);
		const at = text.indexOf("@", slash);
		if (at < 0) return { name: text, version: "" };
		return { name: text.slice(0, at), version: text.slice(at + 1) };
	}
	const at = text.lastIndexOf("@");
	if (at <= 0) return { name: text, version: "" };
	return { name: text.slice(0, at), version: text.slice(at + 1) };
}

function registryUrl(name) {
	return `https://registry.npmjs.org/${name.replace("/", "%2f")}`;
}

async function fetchJson(url) {
	const response = await fetch(url, { headers: { accept: "application/json", "user-agent": "computerplease-npm" } });
	if (!response.ok) throw new Error(`registry ${response.status} for ${url}`);
	return response.json();
}

async function packument(name) {
	const response = await fetch(registryUrl(name), {
		headers: { accept: "application/vnd.npm.install-v1+json", "user-agent": "computerplease-npm" },
	});
	if (!response.ok) throw new Error(`registry ${response.status} for ${name}`);
	return response.json();
}

function b64(bytes) {
	let out = "";
	const step = 0x8000;
	for (let i = 0; i < bytes.length; i += step) {
		out += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
	}
	return btoa(out);
}

function unb64(value) {
	const raw = atob(value);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

class ByteReader {
	constructor(stream) {
		this.reader = stream.getReader();
		this.buf = new Uint8Array(0);
		this.done = false;
	}
	async take(n) {
		while (this.buf.length < n && !this.done) {
			const next = await this.reader.read();
			if (next.done) { this.done = true; break; }
			const merged = new Uint8Array(this.buf.length + next.value.length);
			merged.set(this.buf);
			merged.set(next.value, this.buf.length);
			this.buf = merged;
		}
		if (!this.buf.length) return null;
		const nread = Math.min(n, this.buf.length);
		const out = this.buf.slice(0, nread);
		const rest = new Uint8Array(this.buf.length - nread);
		rest.set(this.buf.subarray(nread));
		this.buf = rest;
		return out;
	}
	async discard(n) {
		let left = n;
		while (left > 0) {
			const chunk = await this.take(Math.min(left, CHUNK));
			if (!chunk?.length) return;
			left -= chunk.length;
		}
	}
}

function cstr(bytes) {
	const end = bytes.indexOf(0);
	return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function octal(bytes) {
	const text = cstr(bytes).trim();
	if (!text) return 0;
	const value = parseInt(text, 8);
	return Number.isFinite(value) ? value : 0;
}

function isZero(block) {
	for (let i = 0; i < block.length; i++) if (block[i]) return false;
	return true;
}

function parsePax(text) {
	const map = {};
	let offset = 0;
	while (offset < text.length) {
		const space = text.indexOf(" ", offset);
		if (space < 0) break;
		const len = Number(text.slice(offset, space));
		if (!len) break;
		const body = text.slice(space + 1, offset + len);
		const eq = body.indexOf("=");
		if (eq > 0) map[body.slice(0, eq)] = body.slice(eq + 1).replace(/\n$/, "");
		offset += len;
	}
	return map;
}

/**
 * Stream a gzipped ustar/pax/gnu tar. `sink.data` is called with file bytes
 * as they arrive; directories and links get a single `sink.entry`.
 */
export async function extractTarGz(stream, sink) {
	const reader = new ByteReader(stream.pipeThrough(new DecompressionStream("gzip")));
	let pendingName = "";
	let globalPax = {};
	let nextPax = {};
	let zeros = 0;
	for (;;) {
		const header = await reader.take(512);
		if (!header || header.length < 512) return;
		if (isZero(header)) {
			if (++zeros >= 2) return;
			continue;
		}
		zeros = 0;
		const type = String.fromCharCode(header[156]);
		const overlay = { ...globalPax, ...nextPax };
		nextPax = {};
		let name = pendingName || overlay.path || (cstr(header.subarray(345, 500)) ? `${cstr(header.subarray(345, 500)).replace(/\/$/, "")}/${cstr(header.subarray(0, 100))}` : cstr(header.subarray(0, 100)));
		pendingName = "";
		const headerSize = octal(header.subarray(124, 136));
		const meta = type === "x" || type === "g" || type === "L" || type === "K";
		let size = !meta && overlay.size ? Number(overlay.size) : headerSize;
		const mode = octal(header.subarray(100, 108)) & 0o7777;
		let link = overlay.linkpath || cstr(header.subarray(157, 257));
		const pad = size % 512 === 0 ? 0 : 512 - (size % 512);
		if (type === "x" || type === "g" || type === "L" || type === "K") {
			const bytes = await readExact(reader, size);
			await reader.discard(pad);
			const text = new TextDecoder().decode(bytes).replace(/\0+$/, "");
			if (type === "L") pendingName = text;
			else if (type === "K") link = text;
			else if (type === "g") globalPax = { ...globalPax, ...parsePax(text) };
			else nextPax = parsePax(text);
			continue;
		}
		if (type === "5") {
			await sink.entry?.({ kind: "dir", name, mode: mode || 0o755 });
			await reader.discard(size + pad);
			continue;
		}
		if (type === "2") {
			await sink.entry?.({ kind: "symlink", name, mode, target: link });
			await reader.discard(size + pad);
			continue;
		}
		if (type === "1") {
			await sink.entry?.({ kind: "link", name, mode, target: link });
			await reader.discard(size + pad);
			continue;
		}
		if (type !== "0" && type !== "\0") {
			await reader.discard(size + pad);
			continue;
		}
		await sink.fileStart?.({ name, mode: mode || 0o644, size });
		let left = size;
		while (left > 0) {
			const chunk = await reader.take(Math.min(left, CHUNK));
			if (!chunk?.length) break;
			await sink.data?.(chunk);
			left -= chunk.length;
		}
		await reader.discard(pad + left);
		await sink.fileEnd?.();
	}
}

async function readExact(reader, size) {
	const out = new Uint8Array(size);
	let filled = 0;
	while (filled < size) {
		const chunk = await reader.take(size - filled);
		if (!chunk?.length) break;
		out.set(chunk, filled);
		filled += chunk.length;
	}
	return out.subarray(0, filled);
}

function safeName(name) {
	const parts = String(name).split("/").filter(part => part && part !== "." && part !== "..");
	if (parts[0] === "package") parts.shift();
	return parts.join("/");
}

/** Same path as r2fs / commands.ts. The extracted Bun bundle, not the ELF. */
const CLAUDE_BUNDLE = "/home/user/.local/lib/claude-code.bundle.js";
const BUN_ENTRY = new TextEncoder().encode("/$bunfs/root/src/entrypoints/cli.js\0// @bun @bytecode @bun-cjs\n");
const BUN_NEXT = new TextEncoder().encode("\0/$bunfs/root/image-processor.js");
const BUN_WRAP = "(function(exports, require, module, __filename, __dirname) {";

function indexOfBytes(hay, needle, from = 0) {
	outer: for (let i = from; i + needle.length <= hay.length; i++) {
		for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
		return i;
	}
	return -1;
}

function concatBytes(a, b) {
	if (!a?.length) return b;
	if (!b?.length) return a;
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

/** Stream the JS bundle out of a Bun standalone, the way qnx/claude-code-qnx does. */
export class BunScanner {
	constructor() {
		this.phase = "seek";
		this.tail = new Uint8Array();
		this.parts = [];
		this.size = 0;
		this.byteTail = new Uint8Array();
		this.byteParts = [];
		this.byteOn = false;
		this.best = null;
		this.rank = 0;
	}
	push(chunk) {
		if (!chunk?.length) return;
		this.#scanModern(chunk);
		if (this.phase === "done") return;
		const data = concatBytes(this.tail, chunk);
		if (this.phase === "seek") {
			const at = indexOfBytes(data, BUN_ENTRY);
			if (at < 0) {
				this.tail = data.subarray(Math.max(0, data.length - (BUN_ENTRY.length - 1)));
				return;
			}
			this.phase = "capture";
			this.tail = new Uint8Array();
			this.#capture(data.subarray(at + BUN_ENTRY.length));
			return;
		}
		this.#capture(data);
	}
	#capture(data) {
		const next = indexOfBytes(data, BUN_NEXT);
		const nul = data.indexOf(0);
		let end = data.length;
		if (next >= 0) end = Math.min(end, next);
		if (nul >= 0) end = Math.min(end, nul);
		if (end) this.parts.push(data.subarray(0, end));
		this.size += end;
		if (end < data.length || this.size > 20 * 1024 * 1024) this.phase = "done";
		this.tail = new Uint8Array();
	}
	#scanModern(chunk) {
		const marker = new TextEncoder().encode("// @bun @bytecode\n");
		let data = concatBytes(this.byteTail, chunk);
		this.byteTail = new Uint8Array();
		let offset = 0;
		while (offset < data.length) {
			if (this.byteOn) {
				const nul = data.indexOf(0, offset);
				if (nul < 0) {
					this.byteParts.push(data.subarray(offset));
					return;
				}
				this.byteParts.push(data.subarray(offset, nul));
				this.#considerModern();
				this.byteParts = [];
				this.byteOn = false;
				offset = nul + 1;
				continue;
			}
			const at = indexOfBytes(data, marker, offset);
			if (at < 0) {
				this.byteTail = data.subarray(Math.max(offset, data.length - (marker.length - 1)));
				return;
			}
			this.byteOn = true;
			offset = at + marker.length;
		}
	}
	#considerModern() {
		const text = new TextDecoder().decode(this.byteParts.reduce((acc, part) => concatBytes(acc, part), new Uint8Array()));
		const rank = text.includes("cli_after_main_import") ? 2
			: text.includes("// Version:") && text.includes("process.argv") ? 1 : 0;
		if (rank > this.rank) { this.best = text; this.rank = rank; }
	}
	finish() {
		if (this.byteOn) this.#considerModern();
		if (this.best && this.best.includes("process.argv")) return this.best;
		if (this.phase === "seek") return null;
		this.phase = "done";
		const bytes = this.parts.reduce((acc, part) => concatBytes(acc, part), new Uint8Array());
		let js = new TextDecoder().decode(bytes).replace(/\0+$/, "").trimEnd();
		if (js.startsWith(BUN_WRAP)) {
			js = js.slice(BUN_WRAP.length);
			if (js.endsWith("})")) js = js.slice(0, -2);
			else if (js.endsWith("})\n")) js = js.slice(0, -3);
			js = js.trim();
		}
		if (!js.includes("require(")) return null;
		return js;
	}
}

function fsOf(env) {
	const raw = env.FS;
	if (!raw || typeof raw.pkg !== "function") return raw;
	const token = env.NPM_TOKEN;
	const call = (op, payload) => raw.pkg(op, { ...(payload || {}), ...(token ? { token } : {}) });
	return {
		mkdir: (path, mode) => call("mkdir", { path, mode }),
		unlink: (path) => call("unlink", { path }),
		symlink: (path, target) => call("symlink", { path, target }),
		link: (from, to) => call("link", { from, to }),
		begin: () => call("begin", {}),
		writeChunk: (blob, seq, base64) => call("writeChunk", { blob, seq, base64 }),
		finish: (path, blob, mode, size) => call("finish", { path, blob, mode, size }),
		list: (prefix) => call("list", { prefix }),
		readSmall: (prefix, maxFile, maxTotal) => call("readSmall", { prefix, maxFile, maxTotal }),
		chmod: (path, mode) => call("chmod", { path, mode }),
	};
}

async function writeUtf8(env, path, text) {
	const fs = fsOf(env);
	const bytes = new TextEncoder().encode(text);
	const blob = await fs.begin();
	let seq = 0;
	for (let offset = 0; offset < bytes.length; offset += CHUNK) {
		await fs.writeChunk(blob, seq++, b64(bytes.subarray(offset, offset + CHUNK)));
	}
	await fs.finish(path, blob, 0o644, bytes.length);
}

async function extractPackageStream(env, tarball, dest, log) {
	const response = await fetch(tarball, { headers: { "user-agent": "computerplease-npm" } });
	if (!response.ok || !response.body) throw new Error(`tarball ${response.status} ${tarball}`);
	await fsOf(env).mkdir(dest, 0o755);
	let sink = null;
	await extractTarGz(response.body, {
		entry: async (entry) => {
			const name = safeName(entry.name);
			if (!name) return;
			const file = `${dest}/${name}`;
			if (entry.kind === "dir") await fsOf(env).mkdir(file, entry.mode || 0o755);
			else if (entry.kind === "symlink") {
				try { await fsOf(env).unlink(file); } catch { /* absent */ }
				await fsOf(env).symlink(file, entry.target || "");
			} else if (entry.kind === "link") {
				const targetName = safeName(entry.target || "");
				try { await fsOf(env).unlink(file); } catch { /* absent */ }
				await fsOf(env).link(`${dest}/${targetName}`, file);
			}
		},
		fileStart: async (entry) => {
			const name = safeName(entry.name);
			if (!name) { sink = null; return; }
			if (entry.size > 8 * 1024 * 1024) log(`  ${name} (${(entry.size / 1024 / 1024).toFixed(1)} MiB)`);
			const blob = await fsOf(env).begin();
			const scan = entry.size > 1024 * 1024 && (name === "claude" || name.endsWith("claude.exe"));
			sink = { file: `${dest}/${name}`, mode: entry.mode || 0o644, blob, seq: 0, size: 0, pending: new Uint8Array(0), scan: scan ? new BunScanner() : null };
		},
		data: async (chunk) => {
			if (!sink || !chunk?.length) return;
			sink.scan?.push(chunk);
			const merged = new Uint8Array(sink.pending.length + chunk.length);
			merged.set(sink.pending);
			merged.set(chunk, sink.pending.length);
			let offset = 0;
			while (merged.length - offset >= CHUNK) {
				await fsOf(env).writeChunk(sink.blob, sink.seq++, b64(merged.subarray(offset, offset + CHUNK)));
				offset += CHUNK;
				sink.size += CHUNK;
			}
			sink.pending = merged.slice(offset);
		},
		fileEnd: async () => {
			if (!sink) return;
			if (sink.pending.length) {
				await fsOf(env).writeChunk(sink.blob, sink.seq, b64(sink.pending));
				sink.size += sink.pending.length;
			}
			await fsOf(env).finish(sink.file, sink.blob, sink.mode, sink.size);
			const js = sink.scan?.finish();
			if (js) {
				log(`extracted Bun bundle (${(js.length / 1024).toFixed(0)} KB) -> ${CLAUDE_BUNDLE}`);
				await writeUtf8(env, CLAUDE_BUNDLE, js);
			}
			sink = null;
		},
	});
}

function ioError(code, message) {
	const error = new Error(message || code);
	error.code = code;
	return error;
}

class MemFs {
	constructor(nodes, files) {
		this.nodes = new Map(nodes.map(node => [node.path, { ...node }]));
		this.files = new Map(files);
		this.ops = [];
		this.cache = new Map();
		this.fds = [];
	}
	node(path) {
		const node = this.nodes.get(posix.normalize(path));
		if (!node) throw ioError("ENOENT", `no such file: ${path}`);
		return node;
	}
	stat(path) {
		const node = this.node(path);
		const self = node;
		return {
			size: node.size,
			mode: node.mode,
			ino: node.ino,
			isFile: () => self.kind === "file",
			isDirectory: () => self.kind === "dir",
			isSymbolicLink: () => self.kind === "symlink",
		};
	}
	readFile(path, encoding) {
		const node = this.node(path);
		if (node.kind === "symlink") return this.readFile(this.realpath(path), encoding);
		if (node.kind !== "file") throw ioError("EISDIR", path);
		const data = this.files.get(node.path);
		if (!data) throw ioError("EIO", `${path} is ${node.size} bytes; the dynamic worker did not preload it`);
		if (encoding) return Buffer.from(data).toString(encoding);
		return Buffer.from(data);
	}
	realpath(path, seen = 0) {
		if (seen > 16) throw ioError("ELOOP", path);
		const abs = posix.normalize(path);
		const parts = abs.split("/").filter(Boolean);
		let acc = "";
		for (let i = 0; i < parts.length; i++) {
			acc += `/${parts[i]}`;
			const node = this.nodes.get(acc);
			if (!node) {
				// Ancestors outside the npm prefix (/home, /home/user) are not
				// stored. A missing component is a directory when something
				// lives under it.
				const prefix = `${acc}/`;
				if ([...this.nodes.keys()].some(key => key.startsWith(prefix))) continue;
				throw ioError("ENOENT", `${path} (missing ${acc})`);
			}
			if (node.kind === "symlink") {
				const next = node.target?.startsWith("/") ? node.target : posix.join(posix.dirname(acc), node.target || "");
				const rest = parts.slice(i + 1).join("/");
				return this.realpath(rest ? posix.join(next, rest) : next, seen + 1);
			}
		}
		return acc || "/";
	}
}

function makeFs(mem) {
	const constants = { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_NONBLOCK: 0o4000, O_CREAT: 0o100, O_TRUNC: 0o1000, O_APPEND: 0o2000 };
	return {
		constants,
		statSync: (file) => mem.stat(file),
		lstatSync: (file) => mem.stat(file),
		realpathSync: (file) => mem.realpath(file),
		readFileSync: (file, encoding) => mem.readFile(file, encoding),
		writeFileSync: (file, data, options) => {
			const full = posix.normalize(file);
			const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
			const mode = options?.mode ?? 0o644;
			mem.files.set(full, bytes);
			mem.nodes.set(full, { path: full, kind: "file", mode, size: bytes.length, ino: mem.nodes.get(full)?.ino ?? Math.floor(Math.random() * 1e9), blob: null, target: null, nlink: 1, uid: 1000, gid: 1000, mtime: Date.now() });
			mem.ops.push({ op: "write", path: full, mode, base64: b64(bytes) });
		},
		unlinkSync: (file) => {
			const full = posix.normalize(file);
			if (!mem.nodes.has(full)) throw ioError("ENOENT", full);
			mem.nodes.delete(full);
			mem.files.delete(full);
			mem.ops.push({ op: "unlink", path: full });
		},
		linkSync: (from, to) => {
			const src = mem.node(from);
			const dest = posix.normalize(to);
			if (mem.nodes.has(dest)) throw ioError("EEXIST", dest);
			mem.nodes.set(dest, { ...src, path: dest });
			const bytes = mem.files.get(src.path);
			if (bytes) mem.files.set(dest, bytes);
			mem.ops.push({ op: "link", from: src.path, to: dest });
		},
		copyFileSync: (from, to) => {
			const src = mem.node(from);
			const dest = posix.normalize(to);
			const bytes = mem.files.get(src.path);
			if (bytes) {
				mem.files.set(dest, bytes);
				mem.nodes.set(dest, { ...src, path: dest, ino: Math.floor(Math.random() * 1e9) });
				mem.ops.push({ op: "write", path: dest, mode: src.mode, base64: b64(bytes) });
				return;
			}
			mem.nodes.set(dest, { ...src, path: dest, ino: Math.floor(Math.random() * 1e9) });
			mem.ops.push({ op: "copy", from: src.path, to: dest });
		},
		chmodSync: (file, mode) => {
			const node = mem.node(file);
			node.mode = mode & 0o777;
			mem.ops.push({ op: "chmod", path: node.path, mode: node.mode });
		},
		mkdirSync: (file, options) => {
			const full = posix.normalize(file);
			if (mem.nodes.has(full)) {
				if (options?.recursive) return;
				throw ioError("EEXIST", full);
			}
			mem.nodes.set(full, { path: full, kind: "dir", mode: 0o755, size: 0, ino: 0, blob: null, target: null, nlink: 2, uid: 1000, gid: 1000, mtime: Date.now() });
			mem.ops.push({ op: "mkdir", path: full, mode: 0o755 });
		},
		openSync: (file, flags) => {
			const full = mem.realpath(file);
			const node = mem.node(full);
			const data = mem.files.get(node.path) || new Uint8Array();
			const fd = mem.fds.length;
			mem.fds.push({ path: node.path, data, offset: 0 });
			return fd;
		},
		readSync: (fd, buffer, offset, length, position) => {
			const file = mem.fds[fd];
			if (!file) throw ioError("EBADF", "bad fd");
			const at = position == null || position < 0 ? file.offset : position;
			const n = Math.min(length, Math.max(0, file.data.length - at));
			Buffer.from(file.data).copy(buffer, offset, at, at + n);
			if (position == null || position < 0) file.offset = at + n;
			return n;
		},
		closeSync: (fd) => { mem.fds[fd] = undefined; },
		existsSync: (file) => mem.nodes.has(posix.normalize(file)),
	};
}

function makeRequire(mem, filename, fs) {
	const builtins = {
		fs,
		"node:fs": fs,
		path: posix,
		"node:path": posix,
		os: {
			arch: () => GUEST.cpu,
			platform: () => GUEST.os,
			constants: {},
		},
		"node:os": null,
		child_process: {
			spawnSync: () => ({ status: 1, stdout: "", stderr: "spawn is not available in the dynamic worker\n", error: ioError("ENOSYS", "spawn") }),
		},
		"node:child_process": null,
		"node:module": { findPnpApi: () => null },
	};
	builtins["node:os"] = builtins.os;
	builtins["node:child_process"] = builtins.child_process;
	function require(spec) {
		if (Object.prototype.hasOwnProperty.call(builtins, spec) && builtins[spec]) return builtins[spec];
		if (spec.startsWith("node:")) throw ioError("MODULE_NOT_FOUND", spec);
		const from = posix.dirname(filename);
		let resolved = spec.startsWith(".") ? posix.resolve(from, spec) : null;
		if (!resolved) throw ioError("MODULE_NOT_FOUND", spec);
		if (!posix.extname(resolved)) {
			for (const ext of [".js", ".cjs", ".json", "/index.js", "/package.json"]) {
				const candidate = resolved + (ext.startsWith("/") ? ext : ext);
				if (mem.nodes.has(candidate) || mem.nodes.has(posix.normalize(candidate))) { resolved = candidate; break; }
			}
		}
		resolved = posix.normalize(resolved);
		if (mem.cache.has(resolved)) return mem.cache.get(resolved);
		if (resolved.endsWith(".json")) {
			const value = JSON.parse(mem.readFile(resolved, "utf8"));
			mem.cache.set(resolved, value);
			return value;
		}
		const source = mem.readFile(resolved, "utf8");
		const module = { exports: {}, filename: resolved, id: resolved };
		mem.cache.set(resolved, module.exports);
		runFunction(mem, resolved, source, module, ["node", resolved], posix.dirname(resolved));
		mem.cache.set(resolved, module.exports);
		return module.exports;
	}
	require.resolve = (spec) => { throw ioError("MODULE_NOT_FOUND", spec); };
	return require;
}

export function setupScript(mem, filename, argv, cwd) {
	const fs = makeFs(mem);
	const require = makeRequire(mem, filename, fs);
	const stdout = [];
	const stderr = [];
	const proc = {
		platform: GUEST.os,
		arch: GUEST.cpu,
		version: `v${NODE_VERSION}`,
		versions: { node: NODE_VERSION },
		env: mem.env,
		argv,
		execPath: "/run/kw/bin/node",
		cwd: () => cwd,
		exitCode: undefined,
		report: { getReport: () => ({ header: {} }) },
		stdout: { write: (chunk) => { stdout.push(String(chunk)); return true; } },
		stderr: { write: (chunk) => { stderr.push(String(chunk)); return true; } },
		exit: (code) => { throw Object.assign(new Error("exit"), { exitCode: code ?? 0, stdout, stderr }); },
	};
	const consoleImpl = {
		log: (...args) => stdout.push(args.map(String).join(" ") + "\n"),
		error: (...args) => stderr.push(args.map(String).join(" ") + "\n"),
		warn: (...args) => stderr.push(args.map(String).join(" ") + "\n"),
		info: (...args) => stdout.push(args.map(String).join(" ") + "\n"),
	};
	return { require, process: proc, console: consoleImpl, stdout, stderr, module: { exports: {} } };
}

function runFunction(mem, filename, source, module, argv, cwd) {
	const host = setupScript(mem, filename, argv, cwd);
	// Hashbang is legal at the start of a script, not inside new Function's body.
	// Dynamic Workers reject new Function; dynamic.ts compiles the script as a
	// module instead. This path is what Node-side tests and nested require() use.
	const body = source.startsWith("#!") ? source.slice(source.indexOf("\n") + 1) : source;
	const fn = new Function("exports", "require", "module", "__filename", "__dirname", "process", "Buffer", "console", body);
	try {
		fn(module.exports, host.require, module, filename, posix.dirname(filename), host.process, Buffer, host.console);
	} catch (error) {
		if (error && Object.prototype.hasOwnProperty.call(error, "exitCode")) {
			return { code: Number(error.exitCode) || 0, stdout: host.stdout.join(""), stderr: host.stderr.join("") };
		}
		throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
			stdout: host.stdout.join(""),
			stderr: host.stderr.join("") + (error?.stack || error) + "\n",
		});
	}
	return { code: host.process.exitCode ?? 0, stdout: host.stdout.join(""), stderr: host.stderr.join("") };
}

export async function loadMem(env, prefix) {
	const nodes = await fsOf(env).list(prefix);
	const small = await fsOf(env).readSmall(prefix, SMALL_FILE, SMALL_TOTAL);
	const files = new Map(small.map(file => [file.path, unb64(file.base64)]));
	const mem = new MemFs(nodes, files);
	mem.env = {};
	return mem;
}

export async function flush(env, mem) {
	for (const op of mem.ops) {
		if (op.op === "unlink") {
			try { await fsOf(env).unlink(op.path); } catch { /* already gone */ }
		} else if (op.op === "link") await fsOf(env).link(op.from, op.to);
		else if (op.op === "copy") await fsOf(env).link(op.from, op.to);
		else if (op.op === "chmod") await fsOf(env).chmod(op.path, op.mode);
		else if (op.op === "mkdir") await fsOf(env).mkdir(op.path, op.mode);
		else if (op.op === "write") {
			const bytes = unb64(op.base64);
			const blob = await fsOf(env).begin();
			await fsOf(env).writeChunk(blob, 0, op.base64);
			await fsOf(env).finish(op.path, blob, op.mode, bytes.length);
		}
	}
	mem.ops.length = 0;
}

function splitCommand(command) {
	const out = [];
	let cur = "";
	let quote = "";
	for (const ch of command) {
		if (quote) {
			if (ch === quote) quote = "";
			else cur += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ""; } }
		else cur += ch;
	}
	if (cur) out.push(cur);
	return out;
}

async function runLifecycle(env, prefix, pkgDir, command, envVars) {
	const mem = await loadMem(env, prefix);
	mem.env = envVars;
	const parts = splitCommand(command);
	if (parts[0] !== "node") {
		return { code: 1, stdout: "", stderr: `npm: only node lifecycle scripts run in the dynamic worker (${command})\n` };
	}
	if (parts[1] === "-e" || parts[1] === "--eval") {
		const source = parts.slice(2).join(" ");
		const result = runFunction(mem, `${pkgDir}/<eval>`, source, { exports: {} }, ["node", "-e", source], pkgDir);
		await flush(env, mem);
		return result;
	}
	const file = posix.normalize(posix.resolve(pkgDir, parts[1]));
	const source = mem.readFile(file, "utf8");
	const result = runFunction(mem, file, source, { exports: {} }, ["node", file, ...parts.slice(2)], pkgDir);
	await flush(env, mem);
	return result;
}

async function linkBins(env, prefix, pkgDir, bins) {
	const binDir = `${prefix}/bin`;
	await fsOf(env).mkdir(binDir, 0o755);
	const entries = typeof bins === "string" ? { [posix.basename(pkgDir)]: bins } : bins || {};
	for (const [name, rel] of Object.entries(entries)) {
		const dest = `${binDir}/${name}`;
		const target = posix.relative(binDir, posix.join(pkgDir, rel));
		try { await fsOf(env).unlink(dest); } catch { /* fresh */ }
		await fsOf(env).symlink(dest, target);
	}
}

async function installGlobal(env, req, log) {
	const prefix = req.prefix;
	const modules = `${prefix}/lib/node_modules`;
	await fsOf(env).mkdir(modules, 0o755);
	const specs = req.args;
	if (!specs.length) return { code: 1, stdout: "", stderr: "npm install -g: missing package\n" };
	const planned = [];
	const seen = new Set();
	async function add(name, spec) {
		if (seen.has(name)) return;
		seen.add(name);
		log(`resolve ${name}${spec ? `@${spec}` : ""}`);
		const pack = await packument(name);
		const version = pickVersion(pack, spec);
		if (!version) throw new Error(`no version of ${name} matches ${spec || "latest"}`);
		const doc = await fetchJson(`${registryUrl(name)}/${version}`);
		if (!platformOk(doc)) {
			log(`skip ${name}@${version} (${(doc.os || []).join(",")}/${(doc.cpu || []).join(",")}/${(doc.libc || []).join(",")})`);
			seen.delete(name);
			return;
		}
		const deps = { ...(doc.dependencies || {}) };
		if (!req.omitOptional) {
			for (const [dep, range] of Object.entries(doc.optionalDependencies || {})) deps[dep] = range;
		}
		for (const [dep, range] of Object.entries(deps)) {
			const optional = !doc.dependencies?.[dep];
			try { await add(dep, range); }
			catch (error) {
				if (!optional) throw error;
				log(`warn optional ${dep} failed: ${error.message}`);
			}
		}
		planned.push({ name, version, doc });
	}
	for (const spec of specs) {
		const parsed = parseSpec(spec);
		await add(parsed.name, parsed.version);
	}
	// Platform filter runs inside add(), but optional deps that don't match
	// were skipped. Re-check: add() calls platformOk and returns without pushing
	// when the package itself doesn't match. Dependencies of a skipped package
	// are not walked because we return first. Good.
	// A matching package is pushed after its deps. Filter planned to those we
	// actually decided to install: add() currently pushes even when? It returns
	// before push when !platformOk. When platform matches it walks deps then pushes.
	for (const pkg of planned) {
		const dest = `${modules}/${pkg.name}`;
		log(`fetch ${pkg.name}@${pkg.version}`);
		await extractPackageStream(env, pkg.doc.dist.tarball, dest, log);
		if (pkg.doc.bin) await linkBins(env, prefix, dest, pkg.doc.bin);
	}
	const scripts = [];
	if (!req.ignoreScripts) {
		for (const pkg of planned) {
			const commands = ["preinstall", "install", "postinstall"].filter(name => pkg.doc.scripts?.[name]).map(name => pkg.doc.scripts[name]);
			for (const command of commands) {
				log(`> ${pkg.name}@${pkg.version} ${command}`);
				scripts.push({
					cwd: `${modules}/${pkg.name}`,
					command,
					env: { ...req.env, npm_config_global: "true", npm_config_omit: req.omitOptional ? "optional" : "" },
				});
			}
		}
	}
	let stdout = `added ${planned.length} package${planned.length === 1 ? "" : "s"} to ${prefix}\n`;
	const bins = planned.flatMap(pkg => Object.keys(typeof pkg.doc.bin === "string" ? { [posix.basename(pkg.name)]: pkg.doc.bin } : pkg.doc.bin || {}));
	if (bins.length) stdout += `bins: ${bins.join(" ")}\n`;
	// Lifecycle scripts are compiled as their own Dynamic Worker modules.
	// new Function is rejected inside a Dynamic Worker.
	return { code: 0, stdout, stderr: "", scripts };
}

function helpNpm() {
	return `usage: npm install -g <pkg>[@version]...
       npm --version
       npm root -g

Installs into /home/user/.local (bin/ is on PATH). The installer runs in a
Dynamic Worker. Packages are stored for the guest and mounted at that prefix.
Flags: --ignore-scripts, --omit=optional.
`;
}

async function opNpm(env, req, log) {
	const argv = req.argv || [];
	let global = false;
	let omitOptional = false;
	let ignoreScripts = false;
	const pos = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-g" || arg === "--global") global = true;
		else if (arg === "--ignore-scripts") ignoreScripts = true;
		else if (arg === "--omit=optional") omitOptional = true;
		else if (arg === "--omit" && argv[i + 1] === "optional") { omitOptional = true; i++; }
		else if (arg === "-v" || arg === "--version") return { code: 0, stdout: "10.9.2\n", stderr: "" };
		else if (arg === "-h" || arg === "--help") return { code: 0, stdout: helpNpm(), stderr: "" };
		else if (arg.startsWith("-")) return { code: 1, stdout: "", stderr: `npm: unsupported flag ${arg}\n` };
		else pos.push(arg);
	}
	const cmd = pos[0] || "help";
	if (cmd === "help") return { code: 0, stdout: helpNpm(), stderr: "" };
	if (cmd === "root" || cmd === "prefix" || cmd === "bin") {
		const root = cmd === "bin" ? `${req.prefix}/bin` : cmd === "prefix" ? req.prefix : `${req.prefix}/lib/node_modules`;
		return { code: 0, stdout: `${root}\n`, stderr: "" };
	}
	if (cmd !== "install" && cmd !== "i" && cmd !== "add") return { code: 1, stdout: "", stderr: `npm: ${cmd} is not implemented\n${helpNpm()}` };
	if (!global) return { code: 1, stdout: "", stderr: "npm: this shim installs globally (-g) into ~/.local. Local installs are not wired to the guest disk.\n" };
	return installGlobal(env, { ...req, args: pos.slice(1), omitOptional, ignoreScripts }, log);
}

async function opNode(env, req, log) {
	const argv = [...(req.argv || [])];
	if (argv.length === 0) return { code: 0, stdout: `v${NODE_VERSION}\nnode: the dynamic worker has no interactive REPL. Use node -e or node script.js\n`, stderr: "" };
	if (argv[0] === "-v" || argv[0] === "--version") return { code: 0, stdout: `v${NODE_VERSION}\n`, stderr: "" };
	if (argv[0] === "-h" || argv[0] === "--help") return { code: 0, stdout: `node v${NODE_VERSION} (dynamic worker, guest platform ${GUEST.os}-${GUEST.cpu}-${GUEST.libc})\nusage: node -e <code>\n       node <script.js> [args]\n`, stderr: "" };
	const mem = await loadMem(env, req.prefix);
	mem.env = { ...req.env };
	for (const file of req.files || []) {
		const bytes = file.base64 ? unb64(file.base64) : new TextEncoder().encode(file.text || "");
		const full = posix.normalize(file.path);
		mem.files.set(full, bytes);
		mem.nodes.set(full, { path: full, kind: "file", mode: 0o644, size: bytes.length, ino: 1, blob: null, target: null, nlink: 1, uid: 1000, gid: 1000, mtime: Date.now() });
	}
	let filename = `${req.cwd || "/home/user"}/<stdin>`;
	let source = req.stdin || "";
	let scriptArgv = ["node"];
	if (argv[0] === "-e" || argv[0] === "--eval") {
		source = argv[1] ?? "";
		scriptArgv = ["node", "-e", source];
		filename = "<eval>";
	} else if (argv[0] === "-") {
		scriptArgv = ["node", "-", ...argv.slice(1)];
	} else {
		filename = posix.isAbsolute(argv[0]) ? posix.normalize(argv[0]) : posix.normalize(posix.resolve(req.cwd || "/home/user", argv[0]));
		if (!mem.nodes.has(filename)) return { code: 1, stdout: "", stderr: `node: cannot find ${filename}\n` };
		const node = mem.nodes.get(filename);
		if (node.kind === "file" && !mem.files.has(filename) && node.size > SMALL_FILE) {
			return { code: 1, stdout: "", stderr: `node: ${filename} is a ${node.size}-byte file. Dynamic Workers run JavaScript, not native executables. If this is a program installed with npm, run it by name so the guest executes it.\n` };
		}
		try { source = mem.readFile(filename, "utf8"); }
		catch (error) { return { code: 1, stdout: "", stderr: `node: ${error.message}\n` }; }
		scriptArgv = ["node", filename, ...argv.slice(1)];
	}
	try {
		const result = runFunction(mem, filename, source, { exports: {} }, scriptArgv, req.cwd || posix.dirname(filename));
		await flush(env, mem);
		return result;
	} catch (error) {
		return { code: 1, stdout: error.stdout || "", stderr: (error.stderr || "") + (error.stack || error.message || error) + "\n" };
	}
	void log;
}

export default {
	async fetch(request, env) {
		const req = await request.json();
		const encoder = new TextEncoder();
		const body = new ReadableStream({
			async start(controller) {
				const log = (text) => controller.enqueue(encoder.encode(`${JSON.stringify({ type: "log", text })}\n`));
				try {
					const result = req.op === "node" ? await opNode(env, req, log) : await opNpm(env, req, log);
					controller.enqueue(encoder.encode(`${JSON.stringify({ type: "done", code: result.code ?? 0, stdout: result.stdout || "", stderr: result.stderr || "", scripts: result.scripts || [] })}\n`));
				} catch (error) {
					controller.enqueue(encoder.encode(`${JSON.stringify({ type: "done", code: 1, stdout: "", stderr: `${error?.stack || error}\n` })}\n`));
				}
				controller.close();
			},
		});
		return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
	},
};
