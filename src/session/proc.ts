import { readdir, readFile } from "node:fs/promises";
import { z } from "zod";

/**
 * Enough to tell whether a process recorded earlier is still the same one.
 *
 * A PID alone is not: the kernel recycles them, and a recycled PID would keep a
 * sandbox alive forever or block a delete. `start` is the process's own start
 * time, so a reused number does not match; `boot` distinguishes two boots whose
 * tick counters happen to agree.
 */
export const ownerSchema = z.object({
	pid: z.int(),
	start: z.string(),
	boot: z.string(),
});

export type Owner = z.infer<typeof ownerSchema>;

/** Linux only, like the rest of playpen: /proc is where this lives. */
async function bootId(): Promise<string> {
	return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
}

/**
 * Field 22 of /proc/<pid>/stat, in clock ticks since boot. Fields are space
 * separated, but field 2 is the executable name in parentheses and may itself
 * contain spaces and parentheses -- so the split starts after the last `)`,
 * which puts field 3 at index 0.
 */
async function startTime(pid: number): Promise<string | null> {
	let stat: string;
	try {
		stat = await readFile(`/proc/${pid}/stat`, "utf8");
	} catch {
		return null;
	}
	const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return rest[19] ?? null;
}

/** The identity a live process has right now, or null if it is not running. */
export async function owner(pid: number): Promise<Owner | null> {
	const start = await startTime(pid);
	if (start === null) return null;
	return { pid, start, boot: await bootId() };
}

export async function self(): Promise<Owner> {
	const me = await owner(process.pid);
	if (me === null) throw new Error(`cannot read /proc/${process.pid}/stat`);
	return me;
}

export async function isLive(owner: Owner): Promise<boolean> {
	if (owner.boot !== (await bootId())) return false;
	return (await startTime(owner.pid)) === owner.start;
}

/**
 * Every process whose argv passes `test`, by its identity when it was found.
 * The identity is read before the argv and checked again after it, so the argv
 * read belongs to that process and not to one that took its pid in between.
 */
export async function processesWhere(
	test: (argv: string[]) => boolean,
): Promise<Owner[]> {
	const pids = (await readdir("/proc"))
		.filter((name) => /^\d+$/.test(name))
		.map(Number);
	const found = await Promise.all(
		pids.map(async (pid) => {
			const identity = await owner(pid);
			if (identity === null) return [];
			const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(
				() => undefined,
			);
			if (cmdline === undefined) return [];
			const argv = cmdline.replace(/\0$/, "").split("\0");
			return test(argv) && (await isLive(identity)) ? [identity] : [];
		}),
	);
	return found.flat();
}
