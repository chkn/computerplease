import runnerSource from "./runner.worker.js";
import pythonSource from "./python.worker.py";
import { NPM_PREFIX } from "./prefix";
import type { Env } from "../../index";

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

export async function runJs(env: Env, tenantId: string, body: Record<string, unknown>, onLog: (text: string) => Promise<void>): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "npm: Worker Loader binding is missing (worker_loaders in wrangler.jsonc)\n" };
	const worker = loader.load({
		compatibilityDate: COMPAT,
		compatibilityFlags: ["nodejs_compat"],
		mainModule: "index.js",
		modules: { "index.js": runnerSource },
		env: { FS: env.VM.get(env.VM.idFromString(tenantId)) },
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

/** Compile a guest script into a Dynamic Worker module. `new Function` is rejected there. */
export async function runScriptModule(env: Env, tenantId: string, job: { source: string; filename: string; argv: string[]; cwd: string; env?: Record<string, string> }): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "node: Worker Loader binding is missing\n" };
	const body = job.source.startsWith("#!") ? job.source.slice(job.source.indexOf("\n") + 1) : job.source;
	const dirname = job.filename.includes("/") ? job.filename.slice(0, job.filename.lastIndexOf("/")) : job.cwd;
	const run = [
		'import { Buffer } from "node:buffer";',
		'import { loadMem, setupScript, flush } from "./runtime.js";',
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
		"      (function (require, module, exports, __filename, __dirname, process, Buffer, console) {",
		body,
		"      })(host.require, module, module.exports, FILENAME, DIRNAME, host.process, Buffer, host.console);",
		"      code = host.process.exitCode ?? 0;",
		"    } catch (error) {",
		"      if (error && Object.prototype.hasOwnProperty.call(error, \"exitCode\")) code = Number(error.exitCode) || 0;",
		"      else { host.stderr.push(String(error && error.stack || error) + \"\\n\"); code = 1; }",
		"    }",
		"    await flush(env, mem);",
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
			modules: { "runtime.js": runnerSource, "run.js": run },
			env: { FS: env.VM.get(env.VM.idFromString(tenantId)) },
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

/** Run JS extracted from the Bun standalone inside a Dynamic Worker. */
export async function runClaudeBundle(env: Env, source: string, args: string[]): Promise<RunResult> {
	const modern = source.includes("/$bunfs/") || source.includes("cli_after_main_import");
	if (modern) return runModernClaude(env, source, args);
	return runClassicClaude(env, source, args);
}

async function runModernClaude(env: Env, source: string, args: string[]): Promise<RunResult> {
	const loader = env.LOADER;
	if (!loader) return { code: 1, stdout: "", stderr: "claude: Worker Loader binding is missing\n" };
	const names = new Set<string>();
	for (const match of source.matchAll(/import\{([^}]+)\}from"\/\$bunfs\/root\/[^"]+"/g)) {
		for (const part of match[1].split(",")) {
			const name = part.split(" as ").pop()?.trim();
			if (name && /^[$A-Za-z_][\w$]*$/.test(name)) names.add(name);
		}
	}
	const stub = [
		"const p = new Proxy(function () { return p; }, { get: () => p, apply: () => p });",
		"export default p;",
		...[...names].map(name => `export const ${name} = p;`),
		"",
	].join("\n");
	const rewritten = source
		.replace(/from"\/\$bunfs\/root\/[^"]+"/g, 'from"./stub.js"')
		.replace(/import"\/\$bunfs\/root\/[^"]+";/g, 'import"./stub.js";')
		.replace(/import\("\/\$bunfs\/root\/[^"]+"\)/g, 'import("./stub.js")')
		.replace(/import\.meta\.require\(/g, "__bunRequire(");
	const install = `
globalThis.__out = [];
globalThis.__err = [];
const take = (buf, chunk) => { buf.push(typeof chunk === "string" ? chunk : ""); return true; };
try { process.stdout.write = (chunk) => take(globalThis.__out, chunk); } catch (e) {}
try { process.stderr.write = (chunk) => take(globalThis.__err, chunk); } catch (e) {}
console.log = (...a) => { globalThis.__out.push(a.map(String).join(" ") + "\\n"); };
console.error = (...a) => { globalThis.__err.push(a.map(String).join(" ") + "\\n"); };
globalThis.__bunRequire = () => ({});
try { process.argv = ${JSON.stringify(["node", "claude", ...args])}; } catch (e) {}
`;
	const launcher = `
import "./install.js";
import "./cli.js";
export default {
  fetch() {
    return Response.json({
      code: 0,
      stdout: (globalThis.__out || []).join(""),
      stderr: (globalThis.__err || []).join(""),
    });
  },
};
`;
	try {
		const worker = loader.load({
			compatibilityDate: COMPAT,
			compatibilityFlags: ["nodejs_compat"],
			mainModule: "launcher.js",
			modules: {
				"install.js": install,
				"stub.js": stub,
				"cli.js": rewritten,
				"launcher.js": launcher,
			},
		});
		const response = await worker.getEntrypoint().fetch(new Request("https://dynamic.worker/claude"));
		const text = await response.text();
		const parsed = JSON.parse(text) as RunResult;
		const version = source.match(/\/\/ Version:\s*([^\n]+)/)?.[1]?.trim();
		let stdout = parsed.stdout || "";
		let stderr = parsed.stderr || "";
		if (!stdout && !stderr) {
			stdout = version ? `${version}\n` : "";
			stderr = "claude: ran the extracted CLI bootstrap inside a Dynamic Worker. " +
				"Claude Code 2.1.335 no longer embeds one cli.js (what the QNX extractor expects); " +
				"the Bun binary holds about 4000 ESM chunks. /$bunfs imports are stubbed, so this does not reach the interactive prompt.\n";
		}
		return { code: parsed.code ?? 0, stdout, stderr };
	} catch (error) {
		const version = source.match(/\/\/ Version:\s*([^\n]+)/)?.[1]?.trim();
		const detail = error instanceof Error ? error.message : String(error);
		return {
			code: 1,
			stdout: version ? `${version} (Claude Code, extracted JS)\n` : "",
			stderr: `claude: Workers runtime stopped in the extracted bundle: ${detail}\nThe Bun binary is ~4000 ESM chunks. This launch loaded the CLI bootstrap with stubbed /$bunfs imports.\n`,
		};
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

