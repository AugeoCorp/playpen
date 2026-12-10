import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempDataHome {
	/** A fresh directory for the test; XDG_DATA_HOME is its `data/`. */
	root: string;
	/** Puts XDG_DATA_HOME back and deletes `root`. */
	remove(): Promise<void>;
}

/**
 * Points XDG_DATA_HOME into a new temporary directory, so whatever playpen
 * keeps there lands where the test can see it and nowhere else.
 */
export async function tempDataHome(): Promise<TempDataHome> {
	const root = await mkdtemp(join(tmpdir(), "playpen-test-"));
	const before = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = join(root, "data");
	return {
		root,
		async remove() {
			// Assigning undefined would leave the string "undefined" behind.
			if (before === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = before;
			await rm(root, { recursive: true, force: true });
		},
	};
}
