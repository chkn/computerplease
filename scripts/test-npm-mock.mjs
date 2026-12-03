// Run the npm Dynamic Worker against an in-memory package store (no wrangler).
import worker from "../src/host/runtime/runner.worker.js";

const CHUNK = 1024 * 1024;
const nodes = new Map();
const chunks = new Map();
let ino = 1;
const norm = (path) => "/" + path.split("/").filter(part => part && part !== "." && part !== "..").join("/");
function row(path) { return nodes.get(norm(path)); }
function ensureDir(path) {
	const full = norm(path);
	if (row(full)?.kind === "dir") return;
	if (row(full)) throw new Error(`EEXIST: ${full}`);
	const parts = full.split("/").filter(Boolean);
	let acc = "";
	for (const part of parts) {
		acc += `/${part}`;
		if (!nodes.has(acc)) nodes.set(acc, { path: acc, kind: "dir", mode: 0o755, size: 0, ino: ++ino, blob: null, target: null, uid: 1000, gid: 1000, mtime: Date.now() });
	}
}
const FS = {
	async mkdir(path) { ensureDir(path); },
	async begin() { return crypto.randomUUID(); },
	async writeChunk(blob, seq, base64) {
		const raw = Buffer.from(base64, "base64");
		chunks.set(`${blob}:${seq}`, raw);
	},
	async finish(path, blob, mode, size) {
		ensureDir(norm(path).replace(/\/[^/]+$/, "") || "/");
		nodes.set(norm(path), { path: norm(path), kind: "file", mode, size, ino: ++ino, blob, target: null, uid: 1000, gid: 1000, mtime: Date.now() });
	},
	async unlink(path) {
		const full = norm(path);
		if (!nodes.has(full)) throw new Error(`ENOENT: ${full}`);
		nodes.delete(full);
	},
	async symlink(path, target) {
		const full = norm(path);
		if (nodes.has(full)) throw new Error(`EEXIST: ${full}`);
		nodes.set(full, { path: full, kind: "symlink", mode: 0o777, size: target.length, ino: ++ino, blob: null, target, uid: 1000, gid: 1000, mtime: Date.now() });
	},
	async link(from, to) {
		const src = row(from);
		if (!src || src.kind !== "file") throw new Error(`ENOENT: ${from}`);
		const dest = norm(to);
		if (nodes.has(dest)) throw new Error(`EEXIST: ${dest}`);
		nodes.set(dest, { ...src, path: dest });
	},
	async chmod(path, mode) {
		const node = row(path);
		if (!node) throw new Error(`ENOENT: ${path}`);
		node.mode = mode;
	},
	async list(prefix) {
		const root = norm(prefix);
		return [...nodes.values()].filter(node => node.path === root || node.path.startsWith(`${root}/`)).map(node => ({ ...node, nlink: 1 }));
	},
	async readSmall(prefix, maxFile, maxTotal) {
		const root = norm(prefix);
		const out = [];
		let total = 0;
		for (const node of nodes.values()) {
			if (node.kind !== "file" || !node.blob) continue;
			if (node.path !== root && !node.path.startsWith(`${root}/`)) continue;
			if (node.size > maxFile || total + node.size > maxTotal) continue;
			const parts = [];
			const seqs = Math.ceil(node.size / CHUNK) || 0;
			for (let seq = 0; seq < seqs; seq++) parts.push(chunks.get(`${node.blob}:${seq}`) || Buffer.alloc(0));
			let buf = Buffer.concat(parts);
			if (buf.length > node.size) buf = buf.subarray(0, node.size);
			out.push({ path: node.path, base64: buf.toString("base64") });
			total += node.size;
		}
		return out;
	},
};
ensureDir("/home/user/.local/lib/node_modules");
ensureDir("/home/user/.local/bin");

const response = await worker.fetch(new Request("https://dynamic.worker/run", {
	method: "POST",
	body: JSON.stringify({
		op: "npm",
		argv: ["install", "-g", "@anthropic-ai/claude-code"],
		cwd: "/home/user",
		env: { HOME: "/home/user" },
		prefix: "/home/user/.local",
	}),
}), { FS });
const text = await response.text();
let code = 1, stdout = "", stderr = "";
for (const line of text.split("\n")) {
	if (!line) continue;
	const message = JSON.parse(line);
	if (message.type === "log") process.stdout.write(`log ${message.text}\n`);
	if (message.type === "done") ({ code, stdout, stderr } = message);
}
process.stdout.write(stdout);
process.stderr.write(stderr);
const bin = row("/home/user/.local/bin/claude");
const exe = [...nodes.values()].find(node => node.path.endsWith("/bin/claude.exe"));
console.log("exit", code);
console.log("bin", bin && { kind: bin.kind, target: bin.target, size: bin.size });
console.log("exe", exe && { path: exe.path, size: exe.size, mode: exe.mode, blob: exe.blob?.slice(0, 8) });
const musl = [...nodes.values()].find(node => node.path.endsWith("/claude-code-linux-arm64-musl/claude"));
console.log("musl bin", musl && { size: musl.size, blob: musl.blob?.slice(0, 8) });
if (code !== 0) process.exit(code);
if (!bin || bin.kind !== "symlink") { console.error("missing claude symlink"); process.exit(1); }
if (!exe || exe.size < 100_000_000) { console.error("claude.exe was not replaced with the native binary"); process.exit(1); }
if (!musl || musl.blob !== exe.blob) { console.error("claude.exe is not a hard link to the musl binary"); process.exit(1); }
console.log("npm install -g mock: native binary linked");
