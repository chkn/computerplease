/**
 * Writes to the shared package bucket are allowed only while npm holds this
 * token. The guest mount never gets one, and neither do node, python, or claude.
 */
const tokens = new Map<string, string>();

const WRITE_OPS = new Set([
	"mkdir", "unlink", "unlinkDir", "symlink", "link", "begin", "writeChunk", "finish", "chmod",
]);

export function isPackageWrite(op: string) {
	return WRITE_OPS.has(op);
}

export function openNpmWrites(tenantId: string) {
	const token = crypto.randomUUID();
	tokens.set(tenantId, token);
	return token;
}

export function closeNpmWrites(tenantId: string) {
	tokens.delete(tenantId);
}

export function npmWriteAllowed(tenantId: string, token: unknown) {
	return typeof token === "string" && token.length > 0 && tokens.get(tenantId) === token;
}
