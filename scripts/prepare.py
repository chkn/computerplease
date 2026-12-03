"""Build the SSH gateway, empty tenant filesystem and shared Codex volume."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tarfile
import tempfile

worker = Path(__file__).resolve().parents[1]
build = worker / ".local/build"
assets = worker / ".local/assets"
cache = worker / ".local/release-0.172.0"
for directory in (build, assets, cache):
    directory.mkdir(parents=True, exist_ok=True)
# Only the two verified release files can enter the public filesystem.
staging = tempfile.TemporaryDirectory(dir=build)
root = Path(staging.name)
root.chmod(0o755)
(root / "codex-resources").mkdir()
(root / "codex-resources").chmod(0o755)
go = os.environ.get("GO", "go")

def find_mke2fs():
    """Homebrew's e2fsprogs is keg-only, so mke2fs is not on PATH."""
    override = os.environ.get("MKE2FS")
    if override:
        if Path(override).is_file() or shutil.which(override):
            return override
        raise SystemExit(f"MKE2FS={override} is not an executable")
    found = shutil.which("mke2fs")
    if found:
        return found
    candidates = []
    brew = shutil.which("brew")
    if brew:
        try:
            prefix = subprocess.check_output(
                [brew, "--prefix", "e2fsprogs"], text=True, stderr=subprocess.DEVNULL).strip()
        except (subprocess.CalledProcessError, OSError):
            prefix = ""
        if prefix:
            candidates.append(Path(prefix) / "sbin" / "mke2fs")
    candidates += [
        Path("/opt/homebrew/opt/e2fsprogs/sbin/mke2fs"),
        Path("/usr/local/opt/e2fsprogs/sbin/mke2fs"),
        Path("/usr/sbin/mke2fs"),
        Path("/sbin/mke2fs"),
    ]
    for path in candidates:
        if path.is_file() and os.access(path, os.X_OK):
            return str(path)
    raise SystemExit(
        "mke2fs was not found.\n"
        "On macOS, Homebrew's e2fsprogs is keg-only and is not on PATH:\n"
        "  brew install e2fsprogs\n"
        "prepare:demo then looks in $(brew --prefix e2fsprogs)/sbin.\n"
        "Or set MKE2FS to the binary.")

mkfs = find_mke2fs()
alpine = worker / "image" / "alpine-ssh.erofs"
if not alpine.is_file():
    raise SystemExit(
        "image/alpine-ssh.erofs is missing. It is not in git.\n"
        "Build it on Linux (Node 24, Zig 0.16, unkernel distro tools) with the\n"
        "steps in README.md under \"Rebuild the Alpine image\". That build does\n"
        "not run on macOS; copy the file into image/ after building it elsewhere.\n"
        "wrangler dev also needs kernel/unkernel-swap.wasm (kernel/README-swap.md).")
env = dict(os.environ, GOOS="js", GOARCH="wasm", GOTELEMETRY="off",
           GOPATH=str(build / "gopath"), GOCACHE=str(build / "gocache"))
subprocess.run([go, "build", "-mod=readonly", "-trimpath", "-ldflags=-s -w",
                "-o", build / "ssh.wasm", "."], cwd=worker / "gateway", env=env, check=True)
goroot = subprocess.check_output([go, "env", "GOROOT"], env=env, text=True).strip()
shutil.copyfile(Path(goroot) / "lib/wasm/wasm_exec.js", build / "wasm_exec.js")

release = "https://github.com/openai/codex/releases/download/rust-v0.172.0"
target = "aarch64-unknown-linux-musl"
def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

for name, expected, dest in (
    ("codex", "28c24ad7fb3bf29c95cd66a12e72d2219f06170efefae8b02002ceb50e2866b9", root / "codex"),
    ("bwrap", "f5065eb8b9ddd9c89cac0ce79ed1aafab5841c7d9c3e73674c94724d6bf8f7c0", root / "codex-resources/bwrap"),
):
    binary = cache / name
    if not binary.exists() or digest(binary) != expected:
        archive = cache / (name + ".tar.gz")
        member = f"{name}-{target}"
        subprocess.run(["curl", "-fLsS", "--retry", "2", f"{release}/{member}.tar.gz",
                        "-o", archive], check=True)
        with tarfile.open(archive) as tar, binary.open("wb") as out:
            shutil.copyfileobj(tar.extractfile(member), out)
        if digest(binary) != expected:
            raise ValueError(f"Incorrect {name} release digest")
    shutil.copyfile(binary, dest)
    dest.chmod(0o555)

def format_disk(name, mib, args):
    path = build / name
    with path.open("wb") as image:
        image.truncate(mib * 1024**2)
    subprocess.run([mkfs, "-q", "-F", "-b", "4096", "-m", "0", *args, path], check=True)
    return path

# Encode only nonzero blocks of a clean 128 MiB ext4 volume. The guest's
# actual block-device capacity provides ordinary filesystem ENOSPC.
empty = format_disk("empty.ext4", 128, ["-t", "ext4", "-L", "kwdata", "-E",
                                        "lazy_itable_init=0,lazy_journal_init=0"])
with empty.open("rb") as src, gzip.open(build / "empty.seed", "wb") as seed:
    for index in range(128 * 256):
        page = src.read(4096)
        if page.count(0) != 4096:
            seed.write(struct.pack(">I", index) + page)
# This asset set contains only pinned public programs. Each file is below
# the Workers Static Assets file limit. Linux demand-pages the executable.
image = format_disk("codex.ext2", 336, ["-t", "ext2", "-L", "codex", "-d", str(root)])
staging.cleanup()
chunks = []
with image.open("rb") as src:
    for index in range(336):
        raw = src.read(1024**2)
        if not any(raw):
            chunks.append(None)
            continue
        compressed = gzip.compress(raw, compresslevel=3, mtime=0)
        sha = hashlib.sha256(compressed).hexdigest()
        chunks.append(sha)
        (assets / f"{sha}.bin").write_bytes(compressed)
(build / "program.json").write_text(json.dumps(chunks))
image.unlink()
empty.unlink()
expected_assets = {sha + ".bin" for sha in chunks if sha} | {"alpine.bin"}
for old_asset in assets.glob("*.bin"):
    if old_asset.name not in expected_assets:
        old_asset.unlink()
shutil.copyfile(worker / "image" / "alpine-ssh.erofs", assets / "alpine.bin")
print(f"Prepared SSH gateway, 128 MiB tenant seed and {len(expected_assets)} assets.")
