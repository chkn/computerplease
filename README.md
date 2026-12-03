# computerplease.dev

`ssh ssh.computerplease.dev`

That’s a persistent Alpine Linux VM, keyed to your SSH key, running inside a Cloudflare Durable Object. The kernel is [unkernel](https://github.com/pithings/unkernel) (by [pi0](https://github.com/pi0)): Linux compiled to WebAssembly, with `kwemu` emulating aarch64. The disk is a SQLite-backed ext4 overlay, so your files are still there after the object hibernates.

A different SSH key gets a different machine. The published host fingerprint for the live demo is `SHA256:7KXGk5GEQX6PiB6rnEeHwavlYdyJki1WfezYlON99Mk`.

It’s a toy. It might vanish.

## How the path works

```
Spectrum TCP :22
  → Worker (SSH gateway, Go compiled to wasm)
    → Durable Object (unkernel + kwemu, Alpine)
      → SQLite (persistent disk)
```

[Spectrum](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/) accepts raw TCP on `ssh.computerplease.dev:22` and hands it to this Worker. The Worker’s `connect()` handler speaks SSH, verifies the client key, and sends the session to `VM.idFromName(fingerprint)`. That Durable Object boots a 64 MiB guest with a 128 MiB disk and 128 MiB of SQLite-backed swap. There is also a WebSocket fallback at `/ws` for when raw TCP isn’t available (`scripts/ssh-proxy.mjs`).

## `npm`, `node`, and `python`

The kernel is a wasm CPU with 64 MiB of RAM, so Node and CPython do not run inside the guest. Those commands are host shims: `/run/kw/bin/{npm,node,python,python3}` forward argv, cwd, and stdio to the tenant Durable Object, which loads a [Dynamic Worker](https://developers.cloudflare.com/dynamic-workers/) (`env.LOADER`) to do the work.

`npm install -g` resolves the registry inside that worker and streams tarballs into one shared R2 bucket (`PACKAGES`). Every VM 9p-mounts that same tree read-only at `/home/user/.local`, and `~/.local/bin` is on `PATH`. Hard links are two metadata objects that name one blob. Only the npm installer can write the bucket: the guest mount answers changes with EROFS, and `node` / `python` / `claude` do not get a write token. A package’s JavaScript runs back in the `node` Dynamic Worker.

```sh
npm install -g @anthropic-ai/claude-code
claude --version
node -e 'console.log(process.platform, process.arch)'
python3 -c 'print("hello")'
```

Scripts see the guest platform (`linux` / `arm64` / musl) so optional dependencies such as `@anthropic-ai/claude-code-linux-arm64-musl` are the ones that get installed. `python` is Workers Python (Pyodide), not CPython: no pip and no native modules. Dynamic Workers reject `eval` / `new Function`, so `node` compiles each script as its own Worker module.

The official `claude` binary is a Bun standalone of about 4000 ESM modules, not one `cli.js` (that layout is what [claude-code-qnx](https://github.com/qnx/claude-code-qnx) extracts). npm reads the `StandaloneModuleGraph` at the `\n---- Bun! ----\n` trailer, stores each module in the same bucket, and points `claude` at `node --claude`. That loads the named graph in a Dynamic Worker instead of execing the ~370 MiB ELF in the 64 MiB guest. `claude --version` prints the real version from the startup imports. `claude --help` also loads `main()` and prints the real usage text.

Codex is still on the program volume if you bring your own OpenAI API key. A signed-in ChatGPT session from a Worker hits a 403, so don’t expect that path to work as-is.

## Outbound TLS to Cloudflare IPs

Workers [`connect()`](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#troubleshooting) cannot open sockets to Cloudflare IP ranges. For those destinations only, the Worker terminates TLS 1.3 with a small demo CA, then uses `fetch()`. The CA cert is installed in the guest at `/etc/ssl/computerplease-ca.pem`. Everything else uses a normal outbound socket, and the guest does its own TLS.

If you deploy your own copy, generate a CA with `scripts/gen-mitm-ca.sh` and put the private key in the `MITM_CA_KEY` Worker secret. Don’t reuse the demo CA.

## Limits

| Resource | Limit |
| --- | --- |
| Guest memory | 64 MiB |
| Guest swap | 128 MiB in this object’s SQLite (`SWAP_MODE=sqlite`). Set `SWAP_MODE=none` to turn it off. |
| Tenant disk | 128 MiB logical (about 101 MiB free at first boot) |
| CPU | 5 minutes per invocation (`limits.cpu_ms`) |
| Sessions | Two per VM |
| New machines | 4 verified new keys per source IP per hour, 500 machines total |
| Session time | 15 s to authenticate, 30 s to request a session, 2 minutes for first boot, 15 minutes idle, 1 hour lifetime |
| `npm` / `node` / `python` | Dynamic Workers. Global packages live in one shared R2 bucket, mounted read-only at `/home/user/.local`. Only npm can write it. `python` is Workers Python, not CPython. |
| Egress | Public IPv4 TCP ports 80 and 443, capped concurrent guest sockets |

unkernel supports one live kernel per isolate thread. The running guest holds a short lease and renews it every 500 ms. If the owner goes silent for more than 3 s, a waiting boot waits one more second and then takes the slot. If the slot is still busy after 8 s, a cold start exits 75.

## Run it locally

You need Node 24+, npm, Go 1.27+, Python 3.11+, OpenSSH, curl, and `mke2fs` from e2fsprogs. On macOS, `brew install e2fsprogs` is enough: Homebrew keeps that binary off `PATH`, and `prepare:demo` looks it up in the Homebrew prefix. Set `MKE2FS` if the binary lives somewhere else.

You also need the Alpine guest image at `image/alpine-ssh.erofs` before `prepare:demo`. That file is not in this repo. Build it on Linux with the steps in [Rebuild the Alpine image](#rebuild-the-alpine-image) (Node 24, Zig 0.16, and the unkernel distro tools). That build does not run on macOS; copy `image/alpine-ssh.erofs` over after you build it on Linux. `npm run dev` also needs `kernel/unkernel-swap.wasm`, which is built the same way ([Rebuild the swap-enabled kernel](#rebuild-the-swap-enabled-kernel)).

```sh
npm ci
npm run prepare:demo
umask 077
mkdir -p .local/production
test -f .local/production/host || ssh-keygen -q -t ed25519 -N '' -C local-demo-host -f .local/production/host
scripts/gen-mitm-ca.sh
cp .dev.vars.example .dev.vars
# Put the base64 host private key and the PKCS#8 CA key into .dev.vars
# (GATEWAY_HOST_KEY and MITM_CA_KEY). See .dev.vars.example.
npm run dev -- --ip 127.0.0.1 --port 8799
```

Then, in another terminal:

```sh
ssh -p 2222 -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes \
  -o HostKeyAlias=box-local -o StrictHostKeyChecking=accept-new \
  user@127.0.0.1
```

`scripts/verify-tenants.py` is a local two-key smoke test against that Wrangler process.

## Deploy

1. Use a Workers Paid account with SQLite Durable Objects, and a zone that can run a [Spectrum TCP app pointing at a Worker](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/). Change the `computerplease.dev` route in `wrangler.jsonc` to your domain.
2. Build the guest image, then `npm ci`, `npm run prepare:demo`, and `npm run dry-run`.
3. Generate an SSH host key and a MITM CA. Upload them as Worker secrets. Don’t put either private key in the repo.

   ```sh
   umask 077
   mkdir -p .local/production
   test -f .local/production/host || ssh-keygen -q -t ed25519 -N '' -C box-gateway -f .local/production/host
   ssh-keygen -lf .local/production/host.pub   # publish this fingerprint
   scripts/gen-mitm-ca.sh
   npx wrangler secret put GATEWAY_HOST_KEY   # paste: base64 < .local/production/host
   npx wrangler secret put MITM_CA_KEY        # paste the contents of src/certs/ca.pkcs8.pem
   npx wrangler secret put ADMIN_TOKEN        # optional, for /admin/*
   npm run deploy
   ```

4. In the zone dashboard: **Spectrum → Create an Application → Workers (tcp)**. Subdomain `ssh`, edge port `22`, origin Worker `computerplease`. Leave edge TLS off. Spectrum passes SSH through to the Worker’s `connect()` handler. Port 2222 in `wrangler.jsonc` is only the local listener.

`ADMIN_TOKEN`, if set, authorizes `GET`/`DELETE /admin/tenants`. The token is a Worker secret; this repo never contains one.

## Rebuild the Alpine image

`image/alpine-ssh.erofs` is a build artifact you produce; it is not in this repo. To build it, you need Linux with Node 24, Zig 0.16, and the [unkernel distro build tools](https://github.com/pithings/unkernel/blob/df6d726/guest/README.md). The patch adds dropbear, bash, and `kw-sshd` to Alpine. The pinned npm package supplies the base kernel used to run Alpine’s package installer, and APK verifies the packages by SHA-256 and Alpine signature.

```sh
project=$(pwd)
npm ci
mkdir -p .local
git clone https://github.com/pithings/unkernel.git .local/unkernel-image
cd .local/unkernel-image
git checkout --detach df6d726178d9f37b141a8f3af5f355cc36590f67
git apply "$project/image/alpine-ssh-image.patch"
install -D -m 0755 "$project/image/kw-sshd" guest/distro/alpine/rootfs/usr/sbin/kw-sshd
KW_BASE_OUT="$project/node_modules/unkernel/dist" \
  KW_DISTRO_FORMATS=erofs guest/build.sh distro alpine
install -m 0644 vendor/build/distro/alpine.erofs "$project/image/alpine-ssh.erofs"
```

Then rerun `npm run prepare:demo`. That step also downloads the pinned Codex 0.172.0 and bubblewrap musl binaries from GitHub releases, verifies their SHA-256, and builds the empty 128 MiB disk seed plus the read-only program volume. Those outputs land in `.local/` and are not committed.

## Rebuild the swap-enabled kernel

The Worker boots `kernel/unkernel-swap.wasm`, a rebuild of the pinned unkernel kernel with `CONFIG_SWAP`, ZSWAP, and ZRAM. That file is not in this repo. Build it with the steps in `kernel/README-swap.md`, or copy one you’ve already built into that path. The live kernel’s SHA-256 is `b167136933ed722b190c41050d6a2a966e4dc8600682f3e3a73c10ed1b45ceed`.

The unkernel npm package still supplies the stock `unkernel.wasm` (no swap) at install time. That wasm is also not committed here. `npm ci` applies `patches/unkernel+0.2.0-261127-3b71fa5.patch` to the installed package.

## A note on `Atomics.waitAsync`

unkernel can wake a short `poll_oneoff` wait through `Atomics.waitAsync`. In workerd that promise sometimes settles outside a request, and the wait’s own `clearTimeout` then throws “Disallowed operation called within global scope”, which freezes the guest. `src/host/wait-async.ts` drops those out-of-request waitAsync results and lets the regular timer finish the wait. Worth reporting upstream.

## unkernel leak patch

`npm ci` (and `npm run deploy`) apply `patches/*.patch` onto `node_modules` through `scripts/apply-patches.mjs`. The unkernel patch releases parked JSPI stacks when a kernel ends, so a stopped guest’s wasm memory can be collected. Without it, each reconnect left the previous guest’s memory in the isolate until the isolate reset.

## License

This project's own code is [MIT](LICENSE), Copyright 2026 Steve Faulkner.

These files keep their original licenses:

- `image/kw-sshd` is GPL-2.0-or-later, Copyright Pooya Parsa.
- `image/alpine-ssh-image.patch`, `kernel/0001-wasm-kw_defconfig-enable-SWAP-ZSWAP-lz4-ZRAM-lz4-lzo.patch`, and `patches/unkernel+0.2.0-261127-3b71fa5.patch` are patches against [unkernel](https://github.com/pithings/unkernel), which is dual-licensed MIT AND GPL-2.0-only.
- The fonts in `src/site/media` are SIL Open Font License (see the license files next to them).
