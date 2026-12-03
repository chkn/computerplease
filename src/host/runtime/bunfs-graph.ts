
import { CA_ROOTS } from "./ca-roots.js";

/** Bun standalone trailer. The 32 bytes before it are the Offsets struct. */
const TRAILER = new TextEncoder().encode("\n---- Bun! ----\n");
const RECORD = 52;
const BUN_ROOT = "/$bunfs/root/";

export interface ByteSource {
	size: number;
	read(offset: number, length: number): Uint8Array | Promise<Uint8Array>;
}

export interface BunModule {
	name: string;
	contents: Uint8Array;
	encoding: number;
	loader: number;
	format: number;
}

export interface BunGraph {
	entryName: string;
	files: BunModule[];
}

export interface ClaudeModule {
	key: string;
	bytes: number;
	imports: string[];
	dynamic: string[];
}

export interface ClaudeManifest {
	version: 1;
	blob: string;
	entry: string;
	mains: string[];
	modules: ClaudeModule[];
}

export function moduleKey(spec: string) {
	const name = spec.startsWith(BUN_ROOT) ? spec.slice(BUN_ROOT.length) : spec;
	if (!name || name.includes("..") || name.startsWith("/")) return null;
	return name;
}

export function workerModuleName(key: string) {
	return key.includes(".") ? key : `${key}.js`;
}

function u32(view: DataView, offset: number) {
	return view.getUint32(offset, true);
}

function viewOf(bytes: Uint8Array) {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function findTrailer(source: ByteSource) {
	const window = Math.min(source.size, 512 * 1024);
	const tail = new Uint8Array(await source.read(source.size - window, window));
	let found = -1;
	for (let i = 0; i <= tail.length - TRAILER.length; i++) {
		let ok = true;
		for (let j = 0; j < TRAILER.length; j++) if (tail[i + j] !== TRAILER[j]) { ok = false; break; }
		if (ok) found = source.size - window + i;
	}
	if (found < 0) throw new Error("Bun trailer not found");
	return found;
}

/** Walk a Bun StandaloneModuleGraph one file at a time. Offsets are relative to the graph, not the ELF. */
export async function walkBunGraph(source: ByteSource, visit: (file: BunModule, index: number, entry: number) => Promise<void> | void) {
	const trailer = await findTrailer(source);
	const offsets = new Uint8Array(await source.read(trailer - 32, 32));
	const head = viewOf(offsets);
	const byteCount = Number(head.getBigUint64(0, true));
	const modOff = head.getUint32(8, true);
	const modLen = head.getUint32(12, true);
	const entry = head.getUint32(16, true);
	if (!Number.isSafeInteger(byteCount) || byteCount <= 0 || trailer < 32 + byteCount) {
		throw new Error("Bun graph offsets are not a standalone module table");
	}
	if (modLen % RECORD !== 0 || modLen / RECORD > 100_000) throw new Error("Bun module table has a bad length");
	const base = trailer - 32 - byteCount;
	const table = new Uint8Array(await source.read(base + modOff, modLen));
	const rows = viewOf(table);
	const count = modLen / RECORD;
	if (entry >= count) throw new Error("Bun entry point is outside the module table");
	for (let i = 0; i < count; i++) {
		const at = i * RECORD;
		const nameOff = u32(rows, at);
		const nameLen = u32(rows, at + 4);
		const bodyOff = u32(rows, at + 8);
		const bodyLen = u32(rows, at + 12);
		const nameBytes = new Uint8Array(await source.read(base + nameOff, nameLen));
		const name = new TextDecoder().decode(nameBytes);
		if (i === 0 && !name.startsWith(BUN_ROOT)) throw new Error("Bun module names are not /$bunfs paths");
		const contents = bodyLen ? new Uint8Array(await source.read(base + bodyOff, bodyLen)) : new Uint8Array();
		await visit({
			name,
			contents,
			encoding: table[at + 48],
			loader: table[at + 49],
			format: table[at + 50],
		}, i, entry);
	}
	return { count, entry };
}

/** Parse a Bun StandaloneModuleGraph. Prefer walkBunGraph when the graph is large. */
export async function parseBunGraph(source: ByteSource): Promise<BunGraph> {
	const files: BunModule[] = [];
	let entryName = "";
	await walkBunGraph(source, (file, index, entry) => {
		if (index === entry) entryName = file.name;
		files.push(file);
	});
	return { entryName, files };
}

function specs(source: string, pattern: RegExp) {
	const out: string[] = [];
	for (const match of source.matchAll(pattern)) {
		const key = moduleKey(match[1] || "");
		if (key && !out.includes(key)) out.push(key);
	}
	return out;
}

/** Rewrite /$bunfs imports to worker-relative specifiers and record the edges. */
export function rewriteBunModule(source: string, isEntry = false) {
	const requires = specs(source, /import\.meta\.require\("(\/\$bunfs\/root\/[^"]+)"\)/g);
	const dynamic = specs(source, /import\("(\/\$bunfs\/root\/[^"]+)"\)/g);
	const staticImports = [
		...specs(source, /from"(\/\$bunfs\/root\/[^"]+)"/g),
		...specs(source, /import"(\/\$bunfs\/root\/[^"]+)"/g),
	];
	let code = source
		.replace(/import\.meta\.require\("(\/\$bunfs\/root\/[^"]+)"\)/g, (_all, spec: string) => `__cpBunRequire("./${moduleKey(spec)}")`)
		.replace(/from"(\/\$bunfs\/root\/[^"]+)"/g, (_all, spec: string) => `from"./${moduleKey(spec)}"`)
		.replace(/import"(\/\$bunfs\/root\/[^"]+)"/g, (_all, spec: string) => `import"./${moduleKey(spec)}"`)
		.replace(/import\("(\/\$bunfs\/root\/[^"]+)"\)/g, (_all, spec: string) => `import("./${moduleKey(spec)}")`);
	code = code.replaceAll("import.meta.require", "globalThis.__cpBunRequire");
	if (requires.length) {
		const lines = requires.map((key, index) => `import * as __cpBunNs${index} from "./${key}";`);
		const map = requires.map((key, index) => `"./${key}": __cpBunNs${index}`).join(", ");
		code = `${lines.join("\n")}\nconst __cpBunRequire = (id) => ({ ${map} })[id] ?? globalThis.__cpBunRequire(id);\n${code}`;
	}
	if (isEntry && code.includes("async function at(")) code = code.replace(/at\(\);\s*$/, "await at();\n");
	const imports = [...new Set([...staticImports, ...requires])];
	return { code, imports, dynamic };
}

export function decodeModule(bytes: Uint8Array, encoding: number) {
	if (encoding === 2) {
		const even = bytes.byteLength % 2 === 0 ? bytes : bytes.subarray(0, bytes.byteLength - 1);
		return new TextDecoder("utf-16le").decode(even);
	}
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function keepModule(file: BunModule, entryName: string) {
	if (file.name === entryName) return true;
	if (file.format === 1) return true;
	return file.name.endsWith(".js") || file.name.endsWith(".mjs");
}

export function mainKeys(entrySource: string) {
	const match = entrySource.match(/\{main:[A-Za-z0-9_$]+\}=await\([^?]*\?import\("(\/\$bunfs\/root\/[^"]+)"\):import\("(\/\$bunfs\/root\/[^"]+)"\)\)/);
	if (!match) return [];
	return [moduleKey(match[1])!, moduleKey(match[2])!];
}

export function isClaudeVersionArgs(args: string[]) {
	return (args.length === 1 || (args.length === 2 && args[1] === "--verbose"))
		&& (args[0] === "--version" || args[0] === "-v" || args[0] === "-V");
}

function addStaticClosure(by: Map<string, ClaudeModule>, seed: string, into: Set<string>) {
	const stack = [seed];
	while (stack.length) {
		const key = stack.pop();
		if (!key || into.has(key)) continue;
		const mod = by.get(key);
		if (!mod) continue;
		into.add(key);
		for (const dep of mod.imports) if (by.has(dep) && !into.has(dep)) stack.push(dep);
	}
}

function closureBytes(by: Map<string, ClaudeModule>, keys: Set<string>) {
	let bytes = 0;
	for (const key of keys) bytes += by.get(key)?.bytes ?? 0;
	return bytes;
}

/** Stay under the Dynamic Worker's 64 MiB code limit after the tls/fs shims. */
const GRAPH_BUDGET = 66_000_000;

/**
 * --version loads the startup imports only. Any other command follows dynamic
 * imports until the worker code budget is full. A chunk left out fails later
 * as "Module not found".
 */
export function selectClaudeModules(manifest: ClaudeManifest, args: string[]) {
	const by = new Map(manifest.modules.map(mod => [mod.key, mod]));
	const version = isClaudeVersionArgs(args);
	const seen = new Set<string>();
	addStaticClosure(by, manifest.entry, seen);
	if (version) return { keys: [...seen], bytes: closureBytes(by, seen), version };
	for (const main of manifest.mains) addStaticClosure(by, main, seen);
	let bytes = closureBytes(by, seen);
	const staticMemo = new Map<string, string[]>();
	const closure = (seed: string) => {
		const hit = staticMemo.get(seed);
		if (hit) return hit;
		const local = new Set<string>();
		const out: string[] = [];
		const stack = [seed];
		while (stack.length) {
			const key = stack.pop();
			if (!key || local.has(key) || !by.has(key)) continue;
			local.add(key);
			out.push(key);
			const deps = by.get(key)?.imports;
			if (deps) for (const dep of deps) stack.push(dep);
		}
		staticMemo.set(seed, out);
		return out;
	};
	const pending = new Set<string>();
	const consider = (key: string) => {
		for (const dep of by.get(key)?.dynamic ?? []) if (by.has(dep) && !seen.has(dep)) pending.add(dep);
	};
	for (const key of seen) consider(key);
	while (pending.size) {
		let bestBytes = Infinity;
		let bestExtra: string[] | null = null;
		let bestDep = "";
		for (const dep of pending) {
			if (seen.has(dep)) continue;
			const extra: string[] = [];
			let extraBytes = 0;
			for (const key of closure(dep)) {
				if (seen.has(key)) continue;
				extra.push(key);
				extraBytes += by.get(key)?.bytes ?? 0;
			}
			if (bytes + extraBytes > GRAPH_BUDGET || extraBytes >= bestBytes) continue;
			bestBytes = extraBytes;
			bestExtra = extra;
			bestDep = dep;
		}
		if (!bestExtra) break;
		pending.delete(bestDep);
		for (const key of bestExtra) {
			seen.add(key);
			consider(key);
		}
		bytes += bestBytes;
	}
	return { keys: [...seen], bytes, version };
}

export function tlsShim() {
	return `
import * as tls from "node:tls";
export const rootCertificates = ${JSON.stringify(CA_ROOTS)};
export function getCACertificates() { return rootCertificates; }
export const TLSSocket = tls.TLSSocket;
export const connect = tls.connect;
export const createSecureContext = tls.createSecureContext;
export const checkServerIdentity = tls.checkServerIdentity;
export const createServer = tls.createServer;
const api = { ...tls, rootCertificates, getCACertificates };
export default api;
`;
}

export function claudePrelude(args: string[]) {
	return `
import __cpTls from "./cp-tls.js";
globalThis.__cpOut = [];
globalThis.__cpErr = [];
const take = (buf, chunk) => {
  if (typeof chunk === "string") buf.push(chunk);
  else if (chunk instanceof Uint8Array) buf.push(new TextDecoder().decode(chunk));
  else if (chunk != null) buf.push(String(chunk));
  return true;
};
try { process.stdout.write = (chunk) => take(globalThis.__cpOut, chunk); } catch (e) {}
try { process.stderr.write = (chunk) => take(globalThis.__cpErr, chunk); } catch (e) {}
console.log = (...a) => { globalThis.__cpOut.push(a.map(String).join(" ") + "\\n"); };
console.error = (...a) => { globalThis.__cpErr.push(a.map(String).join(" ") + "\\n"); };
console.warn = (...a) => { globalThis.__cpErr.push(a.map(String).join(" ") + "\\n"); };
let __cpSeq = 1;
function __cpFill(buf) {
  for (let i = 0; i < buf.length; i++) buf[i] = (__cpSeq + i * 31) & 255;
  __cpSeq = (__cpSeq + buf.length + 1) & 65535;
  return buf;
}
function __cpUuid() {
  const bytes = __cpFill(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
}
globalThis.__cpCrypto = new Proxy(globalThis.crypto, {
  get(target, prop, receiver) {
    if (prop === "randomUUID") return __cpUuid;
    if (prop === "getRandomValues") return __cpFill;
    return Reflect.get(target, prop, receiver);
  },
});
import { createRequire as __cpCreateRequire } from "node:module";
const __cpNodeRequire = __cpCreateRequire("/");
globalThis.__cpBunRequire = (id) => {
  if (id === "tls" || id === "node:tls") return __cpTls;
  if (typeof id === "string" && id.includes("/$bunfs/")) return "\\n";
  const spec = typeof id === "string" && id.startsWith("./") ? id.slice(2) : id;
  try { return __cpNodeRequire(spec); }
  catch (error) { throw new Error("require(" + id + ") failed: " + (error && error.message ? error.message : error)); }
};
try { process.argv = ${JSON.stringify(["node", "claude", ...args])}; } catch (e) {}
try { process.exit = (code) => { const error = new Error("exit"); error.exitCode = code ?? 0; throw error; }; } catch (e) {}
try { process.kill = () => true; } catch (e) {}
function __cpWidth(value) {
  return String(value).replace(/\\x1B\\[[0-?]*[ -/]*[@-~]/g, "").length;
}
globalThis.Bun = {
  stringWidth: __cpWidth,
  sliceAnsi(value, start, end) { return String(value).slice(start ?? 0, end ?? undefined); },
  ant: { CellSegmenter: class { constructor() {} segment(value) { return [String(value)]; } } },
  zstdDecompressSync(value) { return value; },
  zstdDecompress(value) { return Promise.resolve(value); },
};
const timer = { ref() { return timer; }, unref() { return timer; }, hasRef() { return false; } };
try {
  globalThis.setTimeout = () => timer;
  globalThis.setInterval = () => timer;
  globalThis.clearTimeout = () => {};
  globalThis.clearInterval = () => {};
} catch (e) {}
`;
}

/** Sync stand-ins. Workers forbid crypto.getRandomValues and randomUUID during module init. */
export function cryptoShim() {
	return `
import { Buffer } from "node:buffer";
let seq = 1;
function fill(buf) {
  for (let i = 0; i < buf.length; i++) buf[i] = (seq + i * 31) & 255;
  seq = (seq + buf.length + 1) & 0xffff;
  return buf;
}
export function randomBytes(size) {
  return fill(Buffer.alloc(Number(size) || 0));
}
export function randomFillSync(buf) {
  return fill(buf);
}
export function randomInt(max) {
  seq = (seq + 1) & 0xffff;
  return seq % max;
}
export function randomUUID() {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
}
function rotl(x, n) { return ((x << n) | (x >>> (32 - n))) >>> 0; }
function sha1(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const withPad = bytes.length + 9;
  const pad = new Uint8Array((withPad + 63) & ~63);
  pad.set(bytes);
  pad[bytes.length] = 0x80;
  const view = new DataView(pad.buffer);
  view.setUint32(pad.length - 4, (bytes.length * 8) >>> 0, false);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let i = 0; i < pad.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4, false);
    for (let t = 16; t < 80; t++) w[t] = rotl(w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16], 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let t = 0; t < 80; t++) {
      const f = t < 20 ? (b & c) | (~b & d) : t < 40 ? b ^ c ^ d : t < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = t < 20 ? 0x5a827999 : t < 40 ? 0x6ed9eba1 : t < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const temp = (rotl(a, 5) + f + e + k + w[t]) >>> 0;
      e = d; d = c; c = rotl(b, 30); b = a; a = temp;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((h, i) => ov.setUint32(i * 4, h, false));
  return out;
}
function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
function sha256(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const pad = new Uint8Array(((bytes.length + 9 + 63) & ~63));
  pad.set(bytes);
  pad[bytes.length] = 0x80;
  const view = new DataView(pad.buffer);
  view.setUint32(pad.length - 4, (bytes.length * 8) >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let i = 0; i < pad.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = (rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10)) >>> 0;
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let t = 0; t < 64; t++) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[t] + w[t]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((word, i) => ov.setUint32(i * 4, word, false));
  return out;
}
export function createHash(algorithm) {
  const parts = [];
  const api = {
    update(data) { parts.push(Buffer.isBuffer(data) ? data : Buffer.from(data)); return api; },
    digest(encoding) {
      const name = String(algorithm).toLowerCase();
      const raw = name === "sha1" ? sha1(Buffer.concat(parts)) : name === "sha256" ? sha256(Buffer.concat(parts)) : null;
      if (!raw) throw new Error("crypto.createHash(" + algorithm + ") is not in the claude shim");
      const buf = Buffer.from(raw);
      return encoding === "hex" ? buf.toString("hex") : buf;
    },
  };
  return api;
}
export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function unsupported(name) {
  return () => { throw new Error("crypto." + name + " is not available in this worker"); };
}
export const createHmac = unsupported("createHmac");
export const createCipheriv = unsupported("createCipheriv");
export const createDecipheriv = unsupported("createDecipheriv");
export const createPrivateKey = unsupported("createPrivateKey");
export const createPublicKey = unsupported("createPublicKey");
export const generateKeyPairSync = unsupported("generateKeyPairSync");
export const scrypt = unsupported("scrypt");
export const scryptSync = unsupported("scryptSync");
export const sign = unsupported("sign");
export const verify = unsupported("verify");
export const X509Certificate = unsupported("X509Certificate");
`;
}

export function wsShim() {
	return `
class WebSocket {
  constructor() {}
  on() { return this; }
  once() { return this; }
  off() { return this; }
  addEventListener() { return this; }
  removeEventListener() { return this; }
  send() {}
  close() {}
  terminate() {}
  ping() {}
  pong() {}
}
export { WebSocket };
export default WebSocket;
`;
}

// Every Node fs export except readFileSync and promises, which this shim defines itself.
// A missing name on the Workers fs object binds as undefined; omitting it is a link error.
const FS_NAMES = ["Dir", "Dirent", "FileReadStream", "FileWriteStream", "ReadStream", "Stats", "Utf8Stream", "WriteStream", "access", "accessSync", "appendFile", "appendFileSync", "chmod", "chmodSync", "chown", "chownSync", "close", "closeSync", "constants", "copyFile", "copyFileSync", "cp", "cpSync", "createReadStream", "createWriteStream", "exists", "existsSync", "fchmod", "fchmodSync", "fchown", "fchownSync", "fdatasync", "fdatasyncSync", "fstat", "fstatSync", "fsync", "fsyncSync", "ftruncate", "ftruncateSync", "futimes", "futimesSync", "glob", "globSync", "lchmod", "lchmodSync", "lchown", "lchownSync", "link", "linkSync", "lstat", "lstatSync", "lutimes", "lutimesSync", "mkdir", "mkdirSync", "mkdtemp", "mkdtempDisposableSync", "mkdtempSync", "open", "openAsBlob", "openSync", "opendir", "opendirSync", "read", "readFile", "readSync", "readdir", "readdirSync", "readlink", "readlinkSync", "readv", "readvSync", "realpath", "realpathSync", "rename", "renameSync", "rm", "rmSync", "rmdir", "rmdirSync", "stat", "statSync", "statfs", "statfsSync", "symlink", "symlinkSync", "truncate", "truncateSync", "unlink", "unlinkSync", "unwatchFile", "utimes", "utimesSync", "watch", "watchFile", "write", "writeFile", "writeFileSync", "writeSync", "writev", "writevSync"];
const FS_PROMISE_NAMES = ["access", "appendFile", "chmod", "chown", "constants", "copyFile", "cp", "glob", "lchmod", "lchown", "link", "lstat", "lutimes", "mkdir", "mkdtemp", "mkdtempDisposable", "open", "opendir", "readdir", "readlink", "realpath", "rename", "rm", "rmdir", "stat", "statfs", "symlink", "truncate", "unlink", "utimes", "watch", "writeFile"];

function bunfsRead(kind: "sync" | "async") {
	const body = `
  const found = typeof path === "string" && path.includes("$bunfs") ? Buffer.from("\\n") : null;
  if (!found) return fs.${kind === "sync" ? "readFileSync" : "promises.readFile"}(path, options);
  const encoding = typeof options === "string" ? options : options && options.encoding;
  return ${kind === "async" ? "Promise.resolve(" : ""}encoding ? found.toString(encoding) : found${kind === "async" ? ")" : ""};
`;
	return body;
}

export function fsShim() {
	return `
import * as fs from "node:fs";
import { Buffer } from "node:buffer";
export function readFileSync(path, options) {${bunfsRead("sync")}}
export const promises = { ...fs.promises, readFile(path, options) {${bunfsRead("async")}} };
export const { ${FS_NAMES.filter(name => name !== "promises").join(", ")} } = fs;
export default fs;
`;
}

export function fsPromisesShim() {
	return `
import * as fs from "node:fs";
import { Buffer } from "node:buffer";
export function readFile(path, options) {${bunfsRead("async")}}
export const { ${FS_PROMISE_NAMES.join(", ")} } = fs.promises;
export default fs.promises;
`;
}

export function retargetNodeBuiltins(source: string) {
	return source
		.replaceAll('from"crypto"', 'from"./cp-crypto.js"')
		.replaceAll('from"node:crypto"', 'from"./cp-crypto.js"')
		.replaceAll('from"node:tls"', 'from"./cp-tls.js"')
		.replaceAll('from"tls"', 'from"./cp-tls.js"')
		.replaceAll('from"fs/promises"', 'from"./cp-fs-promises.js"')
		.replaceAll('from"fs"', 'from"./cp-fs.js"')
		.replaceAll('from"ws"', 'from"./ws.js"')
		.replaceAll('import("ws")', 'import("./ws.js")')
		.replaceAll("import.meta.require", "globalThis.__cpBunRequire")
		.replaceAll("globalThis.crypto", "globalThis.__cpCrypto")
		// Bun's import.meta.dir is missing here. A builtin plugin passes it as
		// hooksModule.folder, and path.join throws when that value is undefined.
		.replace(/import\.meta\.dir\b/g, "(import.meta.dirname||\"/home/user/.claude\")");
}

export function claudeLauncher(entry: string) {
	const name = workerModuleName(entry);
	// Import inside fetch. Workers reject crypto, timers, and fetch at module scope,
	// and the CLI's startup imports call randomUUID while they evaluate.
	return `
import "./prelude.js";
export default {
  async fetch() {
    let code = 0;
    let extra = "";
    try {
      await import(${JSON.stringify(`./${name}`)});
    } catch (error) {
      if (error && Object.prototype.hasOwnProperty.call(error, "exitCode")) code = Number(error.exitCode) || 0;
      else { extra = String(error && (error.stack || error.message) || error) + "\\n"; code = 1; }
    }
    return Response.json({
      code,
      stdout: (globalThis.__cpOut || []).join(""),
      stderr: (globalThis.__cpErr || []).join("") + extra,
    });
  },
};
`;
}

export function sourcesToModules(sources: { name: string; text: string }[]) {
	const modules: Record<string, string> = {};
	for (const file of sources) modules[workerModuleName(file.name)] = retargetNodeBuiltins(file.text);
	return modules;
}

