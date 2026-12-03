// Host commands: programs in the guest that run here, in the tenant's
// Durable Object. unkernel links /run/kw/bin/NAME to kwbox, which forwards
// argv, cwd, uid, stdin and stdout over vsock (port 1020) to a handler.
//
// The handler is called on the kernel's vsock path, where Worker I/O (fetch,
// RPC, Dynamic Workers) cannot start, and the kernel only makes progress while some live
// request drives it. So each invocation runs as its own request to this
// object: GuestSession.read() (which always runs while a terminal is open)
// starts a self-RPC, VM.runHostJob(), that owns the command until it exits.
// Everything the command does, model calls and guest I/O alike, happens in
// that live request.
//
// To add a command, write one file exporting a HostCommandFactory and list
// it in host/index.ts.
import "./wait-async";
import type { HostCommandContext, KernelInstance } from "unkernel/web";
import type { Env } from "../index";

export interface HostTools {
	/** The running kernel, for commands that act on the guest. */
	vm(): KernelInstance | undefined;
	storage: DurableObjectStorage;
	env: Env;
	/** This tenant Durable Object's id, for the per-machine package store. */
	id: string;
}

/** Runs once per guest process; resolves with its exit status. */
export type HostHandler = (c: HostCommandContext, host: HostTools) => Promise<number>;
export type HostCommandFactory = (host: HostTools) => HostHandler;

const jobs = new Map<string, () => Promise<void>>();

/** VM.runHostJob(): the request that owns one invocation. */
export async function runHostJob(token: string) {
	const job = jobs.get(token);
	jobs.delete(token);
	if (job) await job();
}

export class HostBridge {
	#starts: (() => void)[] = [];
	#need?: { promise: Promise<void>; resolve: () => void };
	#vm?: KernelInstance;
	readonly tools: HostTools;
	constructor(private ctx: DurableObjectState, env: Env) {
		this.tools = { vm: () => this.#vm, storage: ctx.storage, env, id: ctx.id.toString() };
	}
	attach(vm: KernelInstance) {
		this.#vm = vm;
	}

	commands(registry: Record<string, HostCommandFactory>) {
		return Object.fromEntries(Object.entries(registry).map(([name, factory]) => {
			const handler = factory(this.tools);
			return [name, (c: HostCommandContext) => this.#invoke(name, () => handler(c, this.tools))];
		}));
	}

	#invoke(name: string, run: () => Promise<number>) {
		return new Promise<number>(resolve => {
			const token = crypto.randomUUID();
			jobs.set(token, async () => {
				let code = 1;
				try { code = await run(); }
				catch (error) { console.error(`[host] ${name}`, String(error)); }
				resolve(code);
			});
			const env = this.tools.env;
			this.#start(() => {
				const stub = env.VM.get(this.ctx.id) as unknown as { runHostJob(token: string): Promise<void> };
				this.ctx.waitUntil(stub.runHostJob(token).catch(error => {
					console.error(`[host] ${name} request`, String(error));
					if (jobs.delete(token)) resolve(1);
				}));
			});
		});
	}

	#start(fn: () => void) {
		this.#starts.push(fn);
		this.#need?.resolve();
		this.#need = undefined;
	}

	// GuestSession.read()'s pump interface.
	needed(): Promise<void> {
		if (this.#starts.length) return Promise.resolve();
		if (!this.#need) {
			let resolve!: () => void;
			const promise = new Promise<void>(r => { resolve = r; });
			this.#need = { promise, resolve };
		}
		return this.#need.promise;  // one shared promise, however many reads wait
	}
	async pump() {
		for (const fn of this.#starts.splice(0)) fn();
	}
}
