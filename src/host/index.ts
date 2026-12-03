import { node, npm, pythonCommand } from "./runtime/commands";
import { HostBridge, type HostCommandFactory } from "./bridge";
import type { Env } from "../index";
export { HostBridge, runHostJob } from "./bridge";

/** Guest command name -> implementation. One file per command. */
export const hostCommands: Record<string, HostCommandFactory> = {
	npm,
	node,
	python: pythonCommand,
	python3: pythonCommand,
};

const bridges = new WeakMap<DurableObjectState, HostBridge>();
/** One bridge per tenant object; it outlives kernel restarts. */
export function hostBridge(ctx: DurableObjectState, env: Env) {
	let bridge = bridges.get(ctx);
	if (!bridge) bridges.set(ctx, bridge = new HostBridge(ctx, env));
	return bridge;
}
