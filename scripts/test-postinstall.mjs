// Replay claude-code's postinstall against the in-memory store, no 390 MiB download.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import worker from "../src/host/runtime/runner.worker.js";

const PREFIX = "/home/user/.local";
const nodes = new Map();
const files = new Map();
let ino = 1;
const norm = (path) => "/" + String(path).split("/").filter(part => part && part !== "." && part !== "..").join("/");
function ensureDir(path) {
	const parts = norm(path).split("/").filter(Boolean);
	let acc = "";
	for (const part of parts) {
		acc += `/${part}`;
		if (!nodes.has(acc)) nodes.set(acc, { path: acc, kind: "dir", mode: 0o755, size: 0, ino: ++ino, blob: null, target: null, uid: 1000, gid: 1000, mtime: 1 });
	}
}
function put(path, bytes, mode = 0o644) {
	const full = norm(path);
	ensureDir(full.slice(0, full.lastIndexOf("/")) || "/");
	const blob = `b${ino}`;
	nodes.set(full, { path: full, kind: "file", mode, size: bytes.length, ino: ++ino, blob, target: null, uid: 1000, gid: 1000, mtime: 1 });
	files.set(blob, Buffer.from(bytes));
}
function walk(dir, dest) {
	for (const name of readdirSync(dir)) {
		const src = join(dir, name);
		const st = statSync(src);
		if (st.isDirectory()) walk(src, `${dest}/${name}`);
		else put(`${dest}/${name}`, readFileSync(src), st.mode & 0o777);
	}
}
const root = "/home/user/.local/lib/node_modules/@anthropic-ai";
walk("/tmp/claude-inspect/package", `${root}/claude-code`);
put(`${root}/claude-code-linux-arm64-musl/package.json`, JSON.stringify({
	name: "@anthropic-ai/claude-code-linux-arm64-musl",
	version: "2.1.335",
}));
put(`${root}/claude-code-linux-arm64-musl/claude`, Buffer.from("not-a-real-elf-but-linked"), 0o755);

const FS = {
	async list(prefix) {
		const base = norm(prefix);
		return [...nodes.values()].filter(node => node.path === base || node.path.startsWith(`${base}/`)).map(node => ({ ...node, nlink: 1 }));
	},
	async readSmall(prefix, maxFile, maxTotal) {
		const base = norm(prefix);
		const out = [];
		for (const node of nodes.values()) {
			if (node.kind !== "file" || node.size > maxFile) continue;
			if (node.path !== base && !node.path.startsWith(`${base}/`)) continue;
			out.push({ path: node.path, base64: files.get(node.blob).toString("base64") });
		}
		return out;
	},
	async unlink(path) { if (!nodes.delete(norm(path))) throw new Error(`ENOENT: ${path}`); },
	async link(from, to) {
		const src = nodes.get(norm(from));
		if (!src) throw new Error(`ENOENT: ${from}`);
		const dest = norm(to);
		if (nodes.has(dest)) throw new Error(`EEXIST: ${dest}`);
		nodes.set(dest, { ...src, path: dest });
	},
	async chmod(path, mode) { nodes.get(norm(path)).mode = mode; },
	async mkdir(path) { ensureDir(path); },
	async begin() { return `b${++ino}`; },
	async writeChunk() {},
	async finish() {},
	async symlink() {},
};
const response = await worker.fetch(new Request("https://dynamic.worker/run", {
	method: "POST",
	body: JSON.stringify({
		op: "node",
		argv: [`${root}/claude-code/install.cjs`],
		cwd: `${root}/claude-code`,
		env: { HOME: "/home/user" },
		prefix: PREFIX,
	}),
}), { FS });
const text = await response.text();
let done = {};
for (const line of text.split("\n")) if (line) {
	const message = JSON.parse(line);
	if (message.type === "done") done = message;
}
process.stdout.write(done.stdout || "");
process.stderr.write(done.stderr || "");
const exe = nodes.get(`${root}/claude-code/bin/claude.exe`);
const musl = nodes.get(`${root}/claude-code-linux-arm64-musl/claude`);
console.log("exit", done.code, "exe", exe && { size: exe.size, blob: exe.blob, mode: exe.mode }, "same", exe?.blob === musl?.blob);
if (done.code) process.exit(done.code);
if (!exe || exe.blob !== musl.blob) process.exit(1);
console.log("postinstall linked the native file");
