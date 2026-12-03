import runnerSource from "./runner.worker.js";
import pythonSource from "./python.worker.py";
import type { PackageStore } from "./package-store";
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
		env: { FS: env.PACKAGES.get(env.PACKAGES.idFromName(tenantId)) },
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
			env: { FS: env.PACKAGES.get(env.PACKAGES.idFromName(tenantId)) },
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

export type { PackageStore };
