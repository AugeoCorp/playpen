import { readFile } from "node:fs/promises";
import type { z } from "zod";
import { describeIssue } from "./issue.ts";

/**
 * A record playpen keeps under its data directory that is there but cannot be
 * read as one. Every record is written whole, by rename, so this is not a
 * half-written file: another playpen wrote it, or it was edited by hand.
 */
export class UnreadableRecord extends Error {
	readonly path: string;

	constructor(path: string, message: string) {
		super(message);
		this.name = "UnreadableRecord";
		this.path = path;
	}
}

/**
 * Only a missing file is no record. Any other read error is thrown as it is,
 * and a file that is not JSON, or does not fit `schema`, is thrown as an
 * `UnreadableRecord` naming the file, never read as no record.
 */
export async function readRecord<Schema extends z.ZodType>(
	path: string,
	schema: Schema,
): Promise<z.output<Schema> | undefined> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new UnreadableRecord(
			path,
			`${path}: ${err instanceof Error ? err.message : err}`,
		);
	}
	const result = schema.safeParse(parsed);
	if (!result.success)
		throw new UnreadableRecord(path, describeIssue(result.error, path));
	return result.data;
}
