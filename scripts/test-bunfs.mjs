import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cryptoShim, fsPromisesShim, parseBunGraph, retargetNodeBuiltins, rewriteBunModule, selectClaudeModules, tlsShim } from "../src/host/runtime/bunfs-graph.ts";
import { closeNpmWrites, isPackageWrite, npmWriteAllowed, openNpmWrites } from "../src/host/runtime/write-gate.ts";

let failed = 0;
function check(name, cond) {
	if (!cond) { failed++; console.error("FAIL", name); }
	else console.log("ok", name);
}

function graphBytes() {
	const enc = new TextEncoder();
	const name0 = enc.encode("/$bunfs/root/cli");
	const body0 = enc.encode('import"/$bunfs/root/chunk-a.js";import.meta.require("/$bunfs/root/chunk-b.js");async function at(){console.log("2.1.335")}at();\n');
	const name1 = enc.encode("/$bunfs/root/chunk-a.js");
	const body1 = enc.encode("export const a = 1;\n");
	const name2 = enc.encode("/$bunfs/root/chunk-b.js");
	const body2 = enc.encode("export const b = 2;\n");
	const parts = [name0, body0, name1, body1, name2, body2];
	let cursor = 0;
	const spans = parts.map(part => {
		const span = [cursor, part.length];
		cursor += part.length;
		return span;
	});
	const record = (name, body) => {
		const buf = Buffer.alloc(52);
		buf.writeUInt32LE(name[0], 0);
		buf.writeUInt32LE(name[1], 4);
		buf.writeUInt32LE(body[0], 8);
		buf.writeUInt32LE(body[1], 12);
		buf[48] = 1;
		buf[49] = 1;
		buf[50] = 1;
		return buf;
	};
	const table = Buffer.concat([
		record(spans[0], spans[1]),
		record(spans[2], spans[3]),
		record(spans[4], spans[5]),
	]);
	const modOff = cursor;
	cursor += table.length;
	const byteCount = cursor;
	const offsets = Buffer.alloc(32);
	offsets.writeBigUInt64LE(BigInt(byteCount), 0);
	offsets.writeUInt32LE(modOff, 8);
	offsets.writeUInt32LE(table.length, 12);
	offsets.writeUInt32LE(0, 16);
	const trailer = Buffer.from("\n---- Bun! ----\n");
	return new Uint8Array(Buffer.concat([...parts, table, offsets, trailer]));
}

const source = graphBytes();
const graph = await parseBunGraph({ size: source.length, read: (offset, length) => source.subarray(offset, offset + length) });
check("entry is cli", graph.entryName === "/$bunfs/root/cli");
check("three modules", graph.files.length === 3 && graph.files[1].name.endsWith("chunk-a.js"));
const rewritten = rewriteBunModule(new TextDecoder().decode(graph.files[0].contents), true);
check("require becomes a binding", rewritten.code.includes('import * as __cpBunNs0 from "./chunk-b.js"') && rewritten.code.includes("__cpBunRequire("));
check("bare require is global", rewriteBunModule("const Gt=import.meta.require;").code.includes("const Gt=globalThis.__cpBunRequire;"));
check("bunfs import is relative", rewritten.code.includes('import"./chunk-a.js"'));
check("entry awaits startup", rewritten.code.trimEnd().endsWith("await at();"));
check("edges", rewritten.imports.includes("chunk-a.js") && rewritten.imports.includes("chunk-b.js"));

const manifest = {
	version: 1,
	blob: "blob",
	entry: "cli",
	mains: ["chunk-main.js"],
	modules: [
		{ key: "cli", bytes: 10, imports: ["chunk-a.js"], dynamic: ["chunk-small.js", "chunk-huge.js"] },
		{ key: "chunk-a.js", bytes: 4, imports: [], dynamic: [] },
		{ key: "chunk-small.js", bytes: 20, imports: [], dynamic: [] },
		{ key: "chunk-huge.js", bytes: 5_000_000, imports: [], dynamic: [] },
		{ key: "chunk-main.js", bytes: 100, imports: ["chunk-a.js"], dynamic: [] },
	],
};
check("version stays small", selectClaudeModules(manifest, ["--version"]).keys.length === 2);
const help = selectClaudeModules(manifest, ["--help"]);
check("help includes main", help.keys.includes("chunk-main.js") && help.keys.includes("chunk-small.js") && !help.keys.includes("chunk-huge.js"));

check("crypto import retarget", retargetNodeBuiltins('import{randomUUID as jbe}from"crypto";import Q from"ws";import{rootCertificates}from"tls";') === 'import{randomUUID as jbe}from"./cp-crypto.js";import Q from"./ws.js";import{rootCertificates}from"./cp-tls.js";');
check("tls roots", (tlsShim().match(/-----BEGIN CERTIFICATE-----/g) || []).length > 100);
check("bun dir", retargetNodeBuiltins("FP(import.meta.dir,a);q(import.meta.dirname)") === "FP((import.meta.dirname||\"/home/user/.claude\"),a);q(import.meta.dirname)");
check("fs promises chown", fsPromisesShim().includes("chown"));
const dir = mkdtempSync(join(tmpdir(), "cp-crypto-"));
const file = join(dir, "cp-crypto.js");
writeFileSync(file, cryptoShim());
const shim = await import(pathToFileURL(file).href);
check("shim uuid", /^[0-9a-f-]{36}$/.test(shim.randomUUID()) && !shim.cryptoShim);
check("shim sha1", shim.createHash("sha1").update("abc").digest("hex") === createHash("sha1").update("abc").digest("hex"));
check("shim sha256", shim.createHash("sha256").update("abc").digest("hex") === createHash("sha256").update("abc").digest("hex"));

const token = openNpmWrites("tenant");
check("write op", isPackageWrite("finish") && !isPackageWrite("list"));
check("token allows", npmWriteAllowed("tenant", token));
check("other tenant refused", !npmWriteAllowed("other", token));
closeNpmWrites("tenant");
check("token closed", !npmWriteAllowed("tenant", token));

if (failed) {
	console.error(`${failed} failed`);
	process.exit(1);
}
console.log("bunfs tests passed");
