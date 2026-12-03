import { mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { shareDir } from "../config.ts";
import { writeAtomic } from "../fs.ts";
import { describeIssue } from "../issue.ts";
import { entryPattern, entryStartPattern } from "../lima/entry.ts";
import { assertSandboxName } from "../session/identity.ts";
import { ownerSchema } from "../session/proc.ts";

/**
 * A mounted view of a project in which every masked path is an empty,
 * read-only placeholder, whatever the host does at it. Lima shares the view at
 * the project's own path in the guest, so the guest, root included, never
 * reads a masked path. A project with no masks has no view: Lima shares the
 * project itself.
 *
 * `playpen start` names the masks in `share.json`, as it asks for a network
 * policy in `policy.json`, and the network helper runs the view: the helper already
 * lives as long as the VM, outside bwrap, and reattaches when it is restarted.
 */
export interface View {
	/** The host directory Lima shares in place of the project. */
	path: string;
	/** Fixed while the view runs; a change takes a restart of the VM. */
	masked: string[];
	/**
	 * The `FUSEVIEW_VERSION` it runs, fixed as `masked` is; undefined for a
	 * view recorded before records held one.
	 */
	version: number | undefined;
	/** Whether the view's process still runs. */
	alive(): Promise<boolean>;
	/**
	 * Resolves true once the mounted view answers a stat, false once the stat
	 * finds its connection gone, and never while it hangs. Rejects when the
	 * stat fails any other way, which says nothing of the view. The stat runs
	 * in a child process, so a hung one ties up nothing here.
	 */
	probe(): Promise<boolean>;
	/**
	 * Aborts the view's connection, so nothing blocked on it waits any longer,
	 * then kills it, stopped or not.
	 */
	kill(): Promise<void>;
	/** Unmounts the view and waits for it to go. */
	stop(): Promise<void>;
}

/** What each host OS provides; `platform.ts` picks one. */
export interface Share {
	/**
	 * Readies what `startView` runs. `playpen start` calls it in the
	 * foreground, under the sandbox lock, before it spawns the helper.
	 */
	prepareView(): Promise<void>;
	/** Mounts a fresh view and returns once it serves. */
	startView(
		sandbox: string,
		project: string,
		masked: readonly string[],
	): Promise<View>;
	/** The view this sandbox's last helper mounted, if it still runs. */
	liveView(sandbox: string): Promise<View | undefined>;
	/**
	 * The view this sandbox's last helper mounted, while its mount is still at
	 * the mountpoint, whether or not it still runs.
	 */
	mountedView(sandbox: string): Promise<View | undefined>;
}

/** How long the view may take to answer a stat before it counts as hung. */
export const VIEW_PROBE_TIMEOUT_MS = 15_000;

export type ViewFailure = "exited" | "hung";

/**
 * Written before the stop, which can fail, so they say it was begun; and only
 * while qemu runs, so they are never said of a VM that was already down. The
 * session whose shell the stop ends finds the reason there.
 */
export const VIEW_STOP_REASONS: Record<ViewFailure, string> = {
	exited: "playpen is stopping the VM: the masking view exited",
	hung: "playpen is stopping the VM: the masking view stopped responding",
};

/**
 * The view goes before the VM: a thread blocked on a hung view, qemu's
 * included, stays unkillable until it is gone, and `limactl stop -f` (Lima
 * 2.2.0, `store.Inspect`) stats every mount's location and, when that fails,
 * kills nothing. Safe to repeat after a throw partway: `kill` aborts only the
 * connection still mounted here.
 */
export async function abandonView(
	view: View,
	failure: ViewFailure,
): Promise<void> {
	if (failure === "hung") await view.kill();
	await view.stop();
}

export interface ViewPaths {
	dir: string;
	/** The mountpoint, and so the `location` Lima shares. */
	mount: string;
	/** What `playpen start` asks the helper for. */
	request: string;
	/** The running view, written once it serves. */
	record: string;
	/** Why the helper stopped the VM, for the next session to say. */
	stopped: string;
}

export function viewPaths(sandbox: string): ViewPaths {
	assertSandboxName(sandbox);
	const dir = join(shareDir(), sandbox);
	return {
		dir,
		mount: join(dir, "mount"),
		request: join(dir, "share.json"),
		record: join(dir, "view.json"),
		stopped: join(dir, "stopped"),
	};
}

const viewRequest = z.object(
	{
		project: z.string({ error: "must be a path" }),
		masked: z.array(z.string({ error: "must be a string" }), {
			error: "must be an array of strings",
		}),
	},
	{ error: "must hold a JSON object" },
);

export type ViewRequest = z.infer<typeof viewRequest>;

/**
 * The project's masks, asked for whenever it has any, whatever the clone
 * shares: the helper reads lima.yaml as Lima boots it and either mounts a view
 * of them or refuses the boot. Asked for with none when the clone still shares
 * the view, so it boots on one that masks nothing. No request means a project
 * with no masks whose clone shares the project itself.
 */
export async function writeViewRequest(
	sandbox: string,
	request: ViewRequest | undefined,
): Promise<void> {
	const paths = viewPaths(sandbox);
	if (request === undefined) {
		await unlink(paths.request).catch(() => {});
		return;
	}
	await mkdir(paths.dir, { recursive: true, mode: 0o700 });
	await writeAtomic(paths.request, `${JSON.stringify(request)}\n`);
}

/**
 * Only a missing file is no request. Throws on any other read error, and on a
 * file that will not parse, rather than reading it as no request:
 * that would share an empty mountpoint, or start a sandbox with nothing
 * masked.
 */
export async function readViewRequest(
	sandbox: string,
): Promise<ViewRequest | undefined> {
	const path = viewPaths(sandbox).request;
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
		throw new Error(`${path}: ${err instanceof Error ? err.message : err}`);
	}
	const result = viewRequest.safeParse(parsed);
	if (!result.success) throw new Error(describeIssue(result.error, path));
	return result.data;
}

/**
 * Whether the clone's lima.yaml has Lima share this sandbox's view mountpoint
 * at all. Broader than the project-share entry `start` checks for: with no
 * view mounted there, any share of it shows the guest an empty directory.
 * `mountsFor` in session/lifecycle.ts writes `location` first.
 */
export function namesViewMount(limaYaml: string, sandbox: string): boolean {
	return entryStartPattern({ location: viewPaths(sandbox).mount }).test(
		limaYaml,
	);
}

/**
 * Whether the clone's lima.yaml has Lima share this sandbox's view as the
 * project, the whole entry as `mountsFor` in session/lifecycle.ts writes it, so
 * a read-only mount that names the view's path does not count.
 */
export function sharesViewAsProject(
	limaYaml: string,
	sandbox: string,
	project: string,
): boolean {
	return entryPattern({
		location: viewPaths(sandbox).mount,
		mountPoint: project,
		writable: true,
	}).test(limaYaml);
}

/**
 * `pid`, `start` and `boot` are the view process's, not the helper's.
 * `connection` is its FUSE connection, read from mountinfo once it serves
 * rather than from a stat, which a hung view would block.
 */
const viewRecord = ownerSchema.extend({
	masked: z.array(z.string()),
	connection: z.int(),
	version: z.int().optional(),
});

export type ViewRecord = z.infer<typeof viewRecord>;

export async function writeViewRecord(
	sandbox: string,
	record: ViewRecord,
): Promise<void> {
	await writeAtomic(viewPaths(sandbox).record, `${JSON.stringify(record)}\n`);
}

export async function readViewRecord(
	sandbox: string,
): Promise<ViewRecord | undefined> {
	try {
		const raw = await readFile(viewPaths(sandbox).record, "utf8");
		return viewRecord.parse(JSON.parse(raw));
	} catch {
		return undefined;
	}
}

/** No reason clears it, once a session has said it. */
export async function writeStopReason(
	sandbox: string,
	reason: string | undefined,
): Promise<void> {
	const path = viewPaths(sandbox).stopped;
	if (reason === undefined) {
		await unlink(path).catch(() => {});
		return;
	}
	await writeAtomic(path, `${reason}\n`);
}

export async function readStopReason(
	sandbox: string,
): Promise<string | undefined> {
	const reason = await readFile(viewPaths(sandbox).stopped, "utf8").catch(
		() => undefined,
	);
	return reason?.trim();
}
