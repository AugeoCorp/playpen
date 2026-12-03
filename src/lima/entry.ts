/**
 * A mount entry as Lima holds it in lima.yaml, in whichever spacing:
 * `mountsFor` in session/lifecycle.ts writes compact JSON, and `limactl edit`
 * re-emits it on one line with a space after each colon and comma, keys in
 * the same order. Whitespace is allowed only between tokens, so a path is
 * matched exactly.
 */
export function entryPattern(entry: Record<string, unknown>): RegExp {
	return new RegExp(`\\{\\s*${fieldsPattern(entry)}\\s*\\}`, "g");
}

/** An entry whose first fields are these, whatever follows them. */
export function entryStartPattern(fields: Record<string, unknown>): RegExp {
	return new RegExp(`\\{\\s*${fieldsPattern(fields)}\\s*[,}]`, "g");
}

function fieldsPattern(fields: Record<string, unknown>): string {
	return Object.entries(fields)
		.map(([key, value]) => `${jsonPattern(key)}\\s*:\\s*${jsonPattern(value)}`)
		.join("\\s*,\\s*");
}

function jsonPattern(value: unknown): string {
	return JSON.stringify(value).replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}
