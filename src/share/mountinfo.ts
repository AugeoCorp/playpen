import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface Mount {
	/**
	 * The minor number of the mounted device. For FUSE it names the connection
	 * under `/sys/fs/fuse/connections`.
	 */
	minor: number;
}

/**
 * What is mounted at `path`, read from /proc/self/mountinfo. Only the parent
 * directory is resolved, never `path` itself, so a hung mount there cannot
 * block this. Nothing is mounted under a parent that does not exist.
 */
export async function mountAt(path: string): Promise<Mount | undefined> {
	const parent = await realpath(dirname(path)).catch(() => undefined);
	if (parent === undefined) return undefined;
	const mountinfo = await readFile("/proc/self/mountinfo", "utf8");
	return mountIn(mountinfo, join(parent, basename(path)));
}

/**
 * The last entry wins, since a later mount at the same place covers the
 * earlier ones. Each line is `id parent major:minor root mountpoint ...`, with
 * a space, tab, newline or backslash in the mountpoint written as an octal
 * escape (proc(5)).
 */
export function mountIn(mountinfo: string, path: string): Mount | undefined {
	return mountinfo
		.split("\n")
		.map((line) => line.split(" "))
		.filter(
			([, , , , mountpoint]) => decodeMountpoint(mountpoint ?? "") === path,
		)
		.map(([, , device]) => ({ minor: Number(device?.split(":")[1]) }))
		.at(-1);
}

function decodeMountpoint(field: string): string {
	return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
		String.fromCharCode(Number.parseInt(octal, 8)),
	);
}
