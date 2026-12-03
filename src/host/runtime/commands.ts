import type { HostCommandContext } from "unkernel/web";
import type { HostCommandFactory, HostTools } from "../bridge";
import { indexClaudeGraph, readClaudeManifest } from "./bunfs";
import { runLinkedClaude, runJs, runPython, runScriptModule, type NpmScript, type RunResult } from "./dynamic";
import { decodeBase64, readSmall, readText, stat, writeText } from "./r2fs";
import { NPM_PREFIX } from "./prefix";
import { closeNpmWrites, openNpmWrites } from "./write-gate";

const dec = new TextDecoder();

async function readStdin(stream: ReadableStream<Uint8Array>, limit = 1_000_000) {
	const reader = stream.getReader();
	let text = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done || !value || text.length >= limit) return text.slice(0, limit);
		text += dec.decode(value, { stream: true });
	}
}

async function emit(c: HostCommandContext, result: RunResult) {
	if (result.stdout) {
		const writer = c.stdout.getWriter();
		await writer.write(result.stdout).catch(() => {});
		writer.releaseLock();
	}
	if (result.stderr) {
		const writer = c.stderr.getWriter();
		await writer.write(result.stderr).catch(() => {});
		writer.releaseLock();
	}
	return result.code;
}

function logTo(c: HostCommandContext) {
	return async (text: string) => {
		const writer = c.stdout.getWriter();
		await writer.write(text).catch(() => {});
		writer.releaseLock();
	};
}

function guestEnv(c: HostCommandContext) {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(c.env)) if (value.length < 16_000) env[key] = value;
	env.HOME ||= "/home/user";
	return env;
}

function resolveGuestPath(cwd: string, file: string) {
	if (file.startsWith("/")) return file;
	return `${cwd.replace(/\/$/, "") || "/"}/${file}`;
}

/** Read a guest file (including the 9p prefix) as base64, or an error string. */
async function readGuestFile(host: HostTools, file: string, uid: number, cwd: string): Promise<{ base64: string } | { error: string }> {
	const vm = host.vm();
	if (!vm) return { error: "the machine is not running\n" };
	const size = await vm.exec("/bin/sh", ["-c", "wc -c < \"$1\"", "sh", file], { user: uid, cwd, timeout: 20_000 });
	if (size.exitCode !== 0) return { error: `cannot read ${file}\n${size.stderr}` };
	const bytes = Number(size.stdout.trim());
	if (!Number.isFinite(bytes)) return { error: `cannot stat ${file}\n` };
	if (bytes > 1_000_000) return { error: `${file} is ${bytes} bytes. node/python in the dynamic worker only inline scripts up to 1 MiB. Native binaries are executed by the guest, not by node.\n` };
	const encoded = await vm.exec("/bin/sh", ["-c", "base64 \"$1\" | tr -d '\\n'", "sh", file], { user: uid, cwd, timeout: 20_000, maxBuffer: 2_000_000 });
	if (encoded.exitCode !== 0) return { error: encoded.stderr || `cannot read ${file}\n` };
	return { base64: encoded.stdout.trim() };
}

async function runCommand(host: HostTools, c: HostCommandContext, op: "npm" | "node", extra: Record<string, unknown> = {}) {
	try {
		const result = await runJs(host.env, host.id, {
			op,
			argv: [...c.args],
			cwd: c.cwd || "/home/user",
			env: guestEnv(c),
			stdin: c.isTTY.stdin ? "" : await readStdin(c.stdin),
			...extra,
		}, logTo(c));
		return await emit(c, result);
	} catch (error) {
		const writer = c.stderr.getWriter();
		await writer.write(`${op}: ${error instanceof Error ? error.message : error}\n`).catch(() => {});
		writer.releaseLock();
		return 1;
	}
}

function splitCommand(command: string) {
	const out: string[] = [];
	let cur = "";
	let quote = "";
	for (const ch of command) {
		if (quote) {
			if (ch === quote) quote = "";
			else cur += ch;
		} else if (ch === "'" || ch === "\"") quote = ch;
		else if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ""; } }
		else cur += ch;
	}
	if (cur) out.push(cur);
	return out;
}

async function runNpmScript(host: HostTools, c: HostCommandContext, script: NpmScript, writeToken: string) {
	const parts = splitCommand(script.command);
	if (parts[0] !== "node") return emit(c, { code: 1, stdout: "", stderr: `npm: cannot run lifecycle script (${script.command})\n` });
	let source = "";
	let filename = "<eval>";
	let argv = ["node", ...parts.slice(1)];
	if (parts[1] === "-e" || parts[1] === "--eval") {
		source = parts.slice(2).join(" ");
		argv = ["node", "-e", source];
	} else {
		filename = resolveGuestPath(script.cwd, parts[1] || "");
		const files = await readSmall(host.env.PACKAGES, script.cwd, 1_000_000, 8_000_000);
		const file = files.find(entry => entry.path === filename);
		if (!file) return emit(c, { code: 1, stdout: "", stderr: `npm: lifecycle script not found: ${filename}\n` });
		source = new TextDecoder().decode(decodeBase64(file.base64));
	}
	const writer = c.stdout.getWriter();
	await writer.write(`> ${script.command}\n`).catch(() => {});
	writer.releaseLock();
	const result = await runScriptModule(host.env, host.id, { source, filename, argv, cwd: script.cwd, env: script.env }, writeToken);
	return emit(c, result);
}

export const npm: HostCommandFactory = (host) => async (c) => {
	const token = openNpmWrites(host.id);
	try {
		const result = await runJs(host.env, host.id, {
			op: "npm",
			argv: [...c.args],
			cwd: c.cwd || "/home/user",
			env: guestEnv(c),
			stdin: c.isTTY.stdin ? "" : await readStdin(c.stdin),
		}, logTo(c), token);
		if (result.code) return await emit(c, result);
		for (const script of result.scripts ?? []) {
			const code = await runNpmScript(host, c, script, token);
			if (code) return code;
		}
		const note = await installClaudeLauncher(host, async (line) => {
			const writer = c.stdout.getWriter();
			await writer.write(line).catch(() => {});
			writer.releaseLock();
		});
		if (note) result.stdout += note;
		return await emit(c, { code: 0, stdout: result.stdout, stderr: result.stderr });
	} catch (error) {
		return await emit(c, { code: 1, stdout: "", stderr: `npm: ${error instanceof Error ? error.message : error}\n` });
	} finally {
		closeNpmWrites(host.id);
	}
};

const CLAUDE_BUNDLE = "/home/user/.local/lib/claude-code.bundle.js";
const CLAUDE_ELF = "/home/user/.local/lib/node_modules/@anthropic-ai/claude-code-linux-arm64-musl/claude";
const CLAUDE_LAUNCHER = "#!/bin/sh\nexec node --claude \"$@\"\n";

async function installClaudeLauncher(host: HostTools, log: (line: string) => Promise<void>) {
	const elf = await stat(host.env.PACKAGES, CLAUDE_ELF);
	const js = await readText(host.env.PACKAGES, CLAUDE_BUNDLE);
	if (!elf?.blob && !js) return "";
	await writeText(host.env.PACKAGES, `${NPM_PREFIX}/bin/claude`, CLAUDE_LAUNCHER, 0o755);
	if (!elf?.blob) return "claude: launcher installed, but the musl binary is not in the package store yet\n";
	return indexClaudeGraph(host.env.PACKAGES, log);
}

async function runClaude(host: HostTools, c: HostCommandContext, args: string[]) {
	try {
		const manifest = await readClaudeManifest(host.env.PACKAGES);
		if (!manifest) {
			return await emit(c, {
				code: 1,
				stdout: "",
				stderr: "claude: the Bun module graph is not in the package store. Run npm install -g @anthropic-ai/claude-code so npm can link it.\n",
			});
		}
		const result = await runLinkedClaude(host.env, manifest, args);
		return await emit(c, result);
	} catch (error) {
		return await emit(c, { code: 1, stdout: "", stderr: `claude: ${error instanceof Error ? error.message : error}\n` });
	}
}

export const node: HostCommandFactory = (host) => async (c) => {
	const argv = [...c.args];
	if (argv[0] === "--claude") return runClaude(host, c, argv.slice(1));
	if (!argv.length || argv[0] === "-v" || argv[0] === "--version" || argv[0] === "-h" || argv[0] === "--help") {
		return runCommand(host, c, "node");
	}
	let source = "";
	let filename = "<stdin>";
	let scriptArgv = ["node", ...argv];
	const cwd = c.cwd || "/home/user";
	try {
		if (argv[0] === "-e" || argv[0] === "--eval") {
			source = argv[1] ?? "";
			filename = "<eval>";
			scriptArgv = ["node", "-e", source];
		} else if (argv[0] === "-") {
			source = c.isTTY.stdin ? "" : await readStdin(c.stdin);
			scriptArgv = ["node", "-", ...argv.slice(1)];
		} else {
			filename = resolveGuestPath(cwd, argv[0]);
			const loaded = await readGuestFile(host, filename, c.uid, cwd);
			if ("error" in loaded) return await emit(c, { code: 1, stdout: "", stderr: `node: ${loaded.error}` });
			source = new TextDecoder().decode(decodeBase64(loaded.base64));
			scriptArgv = ["node", filename, ...argv.slice(1)];
		}
		const result = await runScriptModule(host.env, host.id, { source, filename, argv: scriptArgv, cwd, env: guestEnv(c) });
		return await emit(c, result);
	} catch (error) {
		return await emit(c, { code: 1, stdout: "", stderr: `node: ${error instanceof Error ? error.message : error}\n` });
	}
};

async function python(host: HostTools, c: HostCommandContext) {
	const argv = [...c.args];
	let code = "";
	let filename = "<stdin>";
	let scriptArgv = ["python", ...argv];
	try {
		if (argv[0] === "-h" || argv[0] === "--help") {
			return await emit(c, { code: 0, stdout: pythonHelp, stderr: "" });
		}
		if (argv[0] === "-V" || argv[0] === "--version") {
			code = "import sys\nprint('Python', sys.version)";
			filename = "<version>";
			scriptArgv = ["python", "--version"];
		} else if (argv[0] === "-c") {
			code = argv[1] ?? "";
			filename = "<string>";
			scriptArgv = ["python", "-c", code, ...argv.slice(2)];
		} else if (argv[0] && !argv[0].startsWith("-")) {
			const file = resolveGuestPath(c.cwd || "/home/user", argv[0]);
			const loaded = await readGuestFile(host, file, c.uid, c.cwd || "/home/user");
			if ("error" in loaded) return await emit(c, { code: 1, stdout: "", stderr: `python: ${loaded.error}` });
			code = new TextDecoder().decode(Uint8Array.from(atob(loaded.base64), ch => ch.charCodeAt(0)));
			filename = file;
			scriptArgv = ["python", file, ...argv.slice(1)];
		} else if (!c.isTTY.stdin) {
			code = await readStdin(c.stdin);
			scriptArgv = ["python", "-", ...argv];
		} else {
			return await emit(c, { code: 0, stdout: pythonHelp, stderr: "" });
		}
		const result = await runPython(host.env, { code, argv: scriptArgv, filename });
		return await emit(c, result);
	} catch (error) {
		return await emit(c, { code: 1, stdout: "", stderr: `python: ${error instanceof Error ? error.message : error}\n` });
	}
}

const pythonHelp = `usage: python -c <code>
       python <script.py> [args]
       python --version

Runs in a Dynamic Worker using Workers Python (Pyodide), not the guest's
CPython. pip and native modules are not available. The script file is read
from the guest; further filesystem access inside the script is not.
`;

export const pythonCommand: HostCommandFactory = (host) => (c) => python(host, c);
