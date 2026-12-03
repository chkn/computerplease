import runnerSource from "./runner.worker.js";
import pythonSource from "./python.worker.py";
import { NPM_PREFIX } from "./prefix";
import type { Env } from "../../index";
import { claudeLauncher, claudePrelude, cryptoShim, fsPromisesShim, fsShim, readClaudeSources, selectClaudeModules, sourcesToModules, tlsShim, wsShim, type ClaudeManifest } from "./bunfs";

export interface WorkerLoader {
	load(code: WorkerCode): WorkerStub;
	get(id: string, callback: () => Promise<WorkerCode> | WorkerCode): WorkerStub;
}

interface WorkerCode {
	compatibilityDate: string;
	compatibilityFlags?: string[];
	mainModule: string;
	modules: Record<string, string | { js?: string; py?: string; cjs?: string }>;
	env?: Record<string, unknown>;
	globalOutbound?: unknown;
}

interface WorkerStub {
	getEntrypoint(): { fetch(request: Request): Promise<Response> };
}

export interface NpmScript {
	cwd: string;
	command: string;
	env?: Record<string, string>;
}

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
	scripts?: NpmScript[];
}

const COMPAT = "2026-12-03";

export async function runJs(env: Env, tenantId: string, body: Record<string, unknown>, onLog: (text: string) => Promise<void>, writeToken = ""): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "npm: Worker Loader binding is missing (worker_loaders in wrangler.jsonc)\n" };
	const worker = loader.load({
		compatibilityDate: COMPAT,
		compatibilityFlags: ["nodejs_compat"],
		mainModule: "index.js",
		modules: { "index.js": runnerSource },
		env: workerFs(env, tenantId, writeToken),
	});
	const response = await worker.getEntrypoint().fetch(new Request("https://dynamic.worker/run", {
		method: "POST",
		body: JSON.stringify({ ...body, prefix: NPM_PREFIX }),
	}));
	if (!response.ok || !response.body) {
		return { code: 1, stdout: "", stderr: `dynamic worker failed: ${response.status} ${await response.text()}\n` };
	}
	return readNdjson(response, onLog);
}

export async function runPython(env: Env, body: Record<string, unknown>): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "python: Worker Loader binding is missing\n" };
	let worker;
	try {
		worker = loader.load({
			compatibilityDate: COMPAT,
			compatibilityFlags: ["python_workers"],
			mainModule: "worker.py",
			modules: { "worker.py": pythonSource },
		});
	} catch (error) {
		return { code: 1, stdout: "", stderr: `python: dynamic worker failed to load (${error instanceof Error ? error.message : error}). Workers Python needs the python_workers flag in this runtime.\n` };
	}
	const response = await worker.getEntrypoint().fetch(new Request("https://dynamic.worker/python", {
		method: "POST",
		body: JSON.stringify(body),
	}));
	const text = await response.text();
	try {
		const parsed = JSON.parse(text) as RunResult;
		return { code: parsed.code ?? 1, stdout: parsed.stdout || "", stderr: parsed.stderr || "" };
	} catch {
		return { code: 1, stdout: "", stderr: text || `python: empty response (${response.status})\n` };
	}
}

async function readNdjson(response: Response, onLog: (text: string) => Promise<void>): Promise<RunResult> {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let result: RunResult = { code: 1, stdout: "", stderr: "dynamic worker returned no result\n" };
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			const message = JSON.parse(line) as { type: string; text?: string; code?: number; stdout?: string; stderr?: string; scripts?: RunResult["scripts"] };
			if (message.type === "log" && message.text) await onLog(message.text.endsWith("\n") ? message.text : `${message.text}\n`);
			else if (message.type === "done") result = { code: message.code ?? 0, stdout: message.stdout || "", stderr: message.stderr || "", scripts: message.scripts };
		}
	}
	return result;
}

function workerFs(env: Env, tenantId: string, writeToken = "") {
	return {
		FS: env.VM.get(env.VM.idFromString(tenantId)),
		...(writeToken ? { NPM_TOKEN: writeToken } : {}),
	};
}

/**
 * Compile a guest script into its own module so it cannot see the package-store
 * binding. `new Function` is rejected inside Dynamic Workers. Pass writeToken
 * only for npm lifecycle scripts; flush then presents that token on writes.
 */
export async function runScriptModule(env: Env, tenantId: string, job: { source: string; filename: string; argv: string[]; cwd: string; env?: Record<string, string> }, writeToken = ""): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "node: Worker Loader binding is missing\n" };
	const body = job.source.startsWith("#!") ? job.source.slice(job.source.indexOf("\n") + 1) : job.source;
	const dirname = job.filename.includes("/") ? job.filename.slice(0, job.filename.lastIndexOf("/")) : job.cwd;
	const user = [
		"export function main(require, module, exports, __filename, __dirname, process, Buffer, console) {",
		body,
		"}",
		"",
	].join("\n");
	const run = [
		'import { Buffer } from "node:buffer";',
		'import { loadMem, setupScript, flush } from "./runtime.js";',
		'import { main } from "./user.js";',
		`const FILENAME = ${JSON.stringify(job.filename)};`,
		`const DIRNAME = ${JSON.stringify(dirname)};`,
		`const ARGV = ${JSON.stringify(job.argv)};`,
		`const CWD = ${JSON.stringify(job.cwd)};`,
		`const ENV = ${JSON.stringify(job.env ?? {})};`,
		`const PREFIX = ${JSON.stringify(NPM_PREFIX)};`,
		"export default {",
		"  async fetch(_request, env) {",
		"    const mem = await loadMem(env, PREFIX);",
		"    mem.env = { ...mem.env, ...ENV };",
		"    const host = setupScript(mem, FILENAME, ARGV, CWD);",
		"    const module = { exports: {} };",
		"    let code = 0;",
		"    try {",
		"      main(host.require, module, module.exports, FILENAME, DIRNAME, host.process, Buffer, host.console);",
		"      code = host.process.exitCode ?? 0;",
		"    } catch (error) {",
		"      if (error && Object.prototype.hasOwnProperty.call(error, \"exitCode\")) code = Number(error.exitCode) || 0;",
		"      else { host.stderr.push(String(error && error.stack || error) + \"\\n\"); code = 1; }",
		"    }",
		"    try { await flush(env, mem); }",
		"    catch (error) { host.stderr.push(String(error && error.message || error) + \"\\n\"); code = code || 1; }",
		"    return Response.json({ code, stdout: host.stdout.join(\"\"), stderr: host.stderr.join(\"\") });",
		"  },",
		"};",
		"",
	].join("\n");
	let worker;
	try {
		worker = loader.load({
			compatibilityDate: COMPAT,
			compatibilityFlags: ["nodejs_compat"],
			mainModule: "run.js",
			modules: { "runtime.js": runnerSource, "user.js": user, "run.js": run },
			env: workerFs(env, tenantId, writeToken),
		});
	} catch (error) {
		return { code: 1, stdout: "", stderr: `node: ${error instanceof Error ? error.message : error}\n` };
	}
	const response = await worker.getEntrypoint().fetch(new Request("https://dynamic.worker/script"));
	const text = await response.text();
	try {
		const parsed = JSON.parse(text) as RunResult;
		return { code: parsed.code ?? 1, stdout: parsed.stdout || "", stderr: parsed.stderr || "" };
	} catch {
		return { code: 1, stdout: "", stderr: text || "node: script worker returned no JSON\n" };
	}
}

const bunShim = `
"use strict";
const FNV_PRIME = 1099511628211n;
const FNV_OFFSET = 14695981039346656037n;
function fnv1a64(input, seed) {
  let hash = BigInt.asUintN(64, seed);
  const buf = typeof input === "string" ? new TextEncoder().encode(input) : input;
  for (const byte of buf) {
    hash = BigInt.asUintN(64, hash ^ BigInt(byte));
    hash = BigInt.asUintN(64, hash * FNV_PRIME);
  }
  return hash;
}
function stripANSI(str) {
  return String(str).replace(/\\x1B(?:[@-Z\\\\-_]|\\[[0-?]*[ -/]*[@-~])/g, "");
}
const exited = Promise.resolve(127);
globalThis.Bun = {
  version: "1.3.14-workers-shim",
  hash(input, seed) { return fnv1a64(input, seed === undefined ? FNV_OFFSET : BigInt.asUintN(64, BigInt(seed))); },
  which() { return null; },
  semver: {
    order(a, b) { return String(a).localeCompare(String(b), undefined, { numeric: true }); },
    satisfies() { return true; },
  },
  YAML: {
    parse() { throw new Error("Bun.YAML is not available in this worker"); },
    stringify() { throw new Error("Bun.YAML is not available in this worker"); },
  },
  JSONL: { parseChunk: null },
  spawn() {
    return { pid: 0, exitCode: 127, exited, kill() {}, stdin: null, stdout: { text: async () => "" }, stderr: { text: async () => "" } };
  },
  wrapAnsi(str) { return String(str); },
  stripANSI,
  stringWidth(str) { return stripANSI(str).length; },
  embeddedFiles: [],
  gc() {},
  generateHeapSnapshot() { return new ArrayBuffer(0); },
  Terminal: null,
  Transpiler: null,
  stdin: null,
};
`;

/** Run a classic single-file Bun bundle. Current Claude Code builds use runLinkedClaude. */
export async function runClaudeBundle(env: Env, source: string, args: string[]): Promise<RunResult> {
	return runClassicClaude(env, source, args);
}

/** Load the named Bun graph in one Dynamic Worker. --version is the small startup set; --help also loads main(). */
export async function runLinkedClaude(env: Env, manifest: ClaudeManifest, args: string[]): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "claude: Worker Loader binding is missing\n" };
	const selected = selectClaudeModules(manifest, args);
	try {
		const sources = await readAllSources(env.PACKAGES, selected.keys);
		if (sources.length !== selected.keys.length) {
			return { code: 1, stdout: "", stderr: `claude: package store is missing ${selected.keys.length - sources.length} linked modules. Run npm install -g @anthropic-ai/claude-code again.\n` };
		}
		return await fetchClaude(loader.load({
			compatibilityDate: COMPAT,
			compatibilityFlags: ["nodejs_compat"],
			mainModule: "launcher.js",
			modules: {
				...sourcesToModules(sources),
				"cp-crypto.js": cryptoShim(),
				"cp-tls.js": tlsShim(),
				"cp-fs.js": fsShim(),
				"cp-fs-promises.js": fsPromisesShim(),
				"ws.js": wsShim(),
				"prelude.js": claudePrelude(args),
				"launcher.js": claudeLauncher(manifest.entry),
			},
		}));
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			code: 1,
			stdout: "",
			stderr: `claude: Workers runtime stopped while loading ${selected.keys.length} modules (${selected.bytes} bytes): ${detail}\n`,
		};
	}
}

async function readAllSources(bucket: Env["PACKAGES"], keys: string[]) {
	const pending = [...keys];
	const out: { name: string; text: string }[] = [];
	while (pending.length) {
		const batch = await readClaudeSources(bucket, pending);
		if (!batch.length) break;
		out.push(...batch);
		const got = new Set(batch.map(file => file.name));
		const next = pending.filter(name => !got.has(name));
		if (next.length === pending.length) break;
		pending.length = 0;
		pending.push(...next);
	}
	return out;
}

async function fetchClaude(worker: WorkerStub, body?: string) {
	const response = await worker.getEntrypoint().fetch(new Request("https://dynamic.worker/claude", body ? { method: "POST", body } : undefined));
	const text = await response.text();
	try {
		const parsed = JSON.parse(text) as RunResult;
		return { code: parsed.code ?? 1, stdout: parsed.stdout || "", stderr: parsed.stderr || "" };
	} catch {
		return { code: 1, stdout: "", stderr: text || "claude: empty response from the linked bundle\n" };
	}
}

async function runClassicClaude(env: Env, source: string, args: string[]): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "claude: Worker Loader binding is missing\n" };
	const launcher = `
const ARGS = ${JSON.stringify(args)};
module.exports = {
  async fetch() {
    require("./bun-shim.cjs");
    const out = [];
    const err = [];
    const take = (buf, chunk) => { buf.push(typeof chunk === "string" ? chunk : ""); return true; };
    try { process.stdout.write = (chunk) => take(out, chunk); } catch (e) {}
    try { process.stderr.write = (chunk) => take(err, chunk); } catch (e) {}
    console.log = (...a) => { out.push(a.map(String).join(" ") + "\\n"); };
    console.error = (...a) => { err.push(a.map(String).join(" ") + "\\n"); };
    try {
      const Module = require("module");
      if (Module && typeof Module._load === "function") {
        const orig = Module._load;
        Module._load = function (request, parent, isMain) {
          if (typeof request === "string" && request.indexOf("$bunfs") !== -1) return {};
          return orig.apply(this, arguments);
        };
      }
    } catch (e) {}
    let code = 0;
    let resolveExit;
    const exited = new Promise((resolve) => { resolveExit = resolve; });
    try { process.exit = (status) => { resolveExit(status ?? 0); const error = new Error("exit"); error.exitCode = status ?? 0; throw error; }; } catch (e) {}
    try { process.argv = ["node", "claude"].concat(ARGS); } catch (e) {}
    try {
      require("./claude-code.cjs");
    } catch (error) {
      if (error && Object.prototype.hasOwnProperty.call(error, "exitCode")) code = Number(error.exitCode) || 0;
      else { err.push(String(error && (error.stack || error.message) || error) + "\\n"); code = 1; }
    }
    await Promise.race([exited.then((status) => { code = Number(status) || 0; }), new Promise((resolve) => setTimeout(resolve, 20000))]);
    return Response.json({ code, stdout: out.join(""), stderr: err.join("") });
  }
};
`;
	let worker;
	try {
		worker = loader.load({
			compatibilityDate: COMPAT,
			compatibilityFlags: ["nodejs_compat"],
			mainModule: "launcher.cjs",
			modules: {
				"bun-shim.cjs": { cjs: bunShim },
				"claude-code.cjs": { cjs: source },
				"launcher.cjs": { cjs: launcher },
			},
		});
	} catch (error) {
		return { code: 1, stdout: "", stderr: `claude: failed to load extracted bundle (${error instanceof Error ? error.message : error})\n` };
	}
	try {
		const response = await worker.getEntrypoint().fetch(new Request("https://dynamic.worker/claude"));
		const text = await response.text();
		const parsed = JSON.parse(text) as RunResult;
		return { code: parsed.code ?? 1, stdout: parsed.stdout || "", stderr: parsed.stderr || "" };
	} catch (error) {
		return { code: 1, stdout: "", stderr: `claude: ${error instanceof Error ? error.message : error}\n` };
	}
}

