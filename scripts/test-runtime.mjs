import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunScanner, extractTarGz, matchList, parseSpec, pickVersion, platformOk, satisfies } from "../src/host/runtime/runner.worker.js";

let failed = 0;
function check(name, cond) {
	if (!cond) { failed++; console.error("FAIL", name); }
	else console.log("ok", name);
}

check("musl arm64 matches", platformOk({ os: ["linux"], cpu: ["arm64"], libc: ["musl"] }));
check("glibc arm64 does not", !platformOk({ os: ["linux"], cpu: ["arm64"], libc: ["glibc"] }));
check("darwin does not", !platformOk({ os: ["darwin"], cpu: ["arm64"] }));
check("empty constraints match", platformOk({}));
check("negated linux does not", !matchList(["!linux"], "linux"));
check("caret", satisfies("1.4.2", "^1.2.3") && !satisfies("2.0.0", "^1.2.3"));
check("exact", satisfies("2.1.335", "2.1.335") && !satisfies("2.1.336", "2.1.335"));
check("spec scoped", parseSpec("@anthropic-ai/claude-code").name === "@anthropic-ai/claude-code" && parseSpec("@anthropic-ai/claude-code@2.1.335").version === "2.1.335");
check("pick latest", pickVersion({ "dist-tags": { latest: "1.2.0" }, versions: { "1.2.0": {}, "1.0.0": {} } }, "") === "1.2.0");
check("pick caret", pickVersion({ "dist-tags": { latest: "2.0.0" }, versions: { "1.2.0": {}, "1.9.0": {}, "2.0.0": {} } }, "^1.2.0") === "1.9.0");

async function entries(bytes) {
	const out = [];
	await extractTarGz(new Response(bytes).body, {
		entry: async (entry) => out.push({ ...entry }),
		fileStart: async (entry) => out.push({ kind: "file", name: entry.name, size: entry.size, mode: entry.mode, data: [] }),
		data: async (chunk) => out[out.length - 1].data.push(chunk),
		fileEnd: async () => {},
	});
	return out.map(entry => entry.data ? { ...entry, text: Buffer.concat(entry.data).toString() } : entry);
}

const dir = mkdtempSync(join(tmpdir(), "tar-"));
const tar = join(dir, "sample.tar.gz");
spawnSync("python3", ["-c", `
import tarfile, os
os.chdir(${JSON.stringify(dir)})
open("hello.txt","w").write("hello tar")
os.symlink("hello.txt", "link")
os.mkdir("sub")
open("sub/long-name-that-forces-a-pax-header-in-many-implementations.txt","w").write("pax")
with tarfile.open(${JSON.stringify(tar)}, "w:gz", format=tarfile.PAX_FORMAT) as t:
    t.add("hello.txt")
    t.add("link")
    t.add("sub")
    t.add("sub/long-name-that-forces-a-pax-header-in-many-implementations.txt")
`], { stdio: "inherit" });
const parsed = await entries(readFileSync(tar));
check("hello file", parsed.some(entry => entry.name === "hello.txt" && entry.text === "hello tar"));
check("symlink", parsed.some(entry => entry.kind === "symlink" && entry.name === "link" && entry.target === "hello.txt"));
check("long pax name", parsed.some(entry => entry.name?.endsWith("pax-header-in-many-implementations.txt") && entry.text === "pax"));

const wrapper = "/tmp/claude-inspect/wrapper.tgz";
try {
	const npmPkg = await entries(readFileSync(wrapper));
	check("claude wrapper package.json", npmPkg.some(entry => entry.name === "package/package.json" && entry.text?.includes("claude-code")));
	check("claude install.cjs", npmPkg.some(entry => entry.name === "package/install.cjs" && entry.text?.includes("detectMusl")));
	check("claude stub", npmPkg.some(entry => entry.name === "package/bin/claude.exe" && entry.text?.includes("native binary not installed")));
} catch (error) {
	console.error("skip wrapper tarball", error.message);
}
rmSync(dir, { recursive: true, force: true });
const marker = new TextEncoder().encode("/$bunfs/root/src/entrypoints/cli.js\0// @bun @bytecode @bun-cjs\n");
const inner = new TextEncoder().encode("(function(exports, require, module, __filename, __dirname) {\nrequire('fs');\nconsole.log('claude');\n})");
const next = new TextEncoder().encode("\0/$bunfs/root/image-processor.js\0tail");
const blob = new Uint8Array(8 + marker.length + inner.length + next.length);
blob.set(marker, 8);
blob.set(inner, 8 + marker.length);
blob.set(next, 8 + marker.length + inner.length);
const scan = new BunScanner();
scan.push(blob.subarray(0, 12));
scan.push(blob.subarray(12));
const extracted = scan.finish();
check("bun bundle extracted", extracted && extracted.includes("require('fs')") && !extracted.startsWith("(function"));

if (failed) { console.error(failed, "failed"); process.exit(1); }
console.log("all runtime checks passed");
