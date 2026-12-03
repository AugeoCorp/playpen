import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { isLive, type Owner, owner, processesWhere } from "../session/proc.ts";
import { capture } from "../sh.ts";
import { sleep } from "../time.ts";
import { buildFuseview, FUSEVIEW_VERSION, fuseviewBinary } from "./build.ts";
import { mountAt } from "./mountinfo.ts";
import {
	readViewRecord,
	type View,
	type ViewControl,
	type ViewRecord,
	viewPaths,
	writeViewRecord,
} from "./view.ts";

/**
 * The Linux view: `fuseview` from `filter/`, run as the user, outside bwrap.
 * Its interface is in `filter/cmd/fuseview/main.go`.
 */

/** How long a view gets to unmount on SIGTERM, and then to die on SIGKILL. */
const STOP_WINDOW_MS = 10_000;

/** fusectl's mountpoint: one directory per FUSE connection, named by minor. */
export const FUSE_CONNECTIONS = "/sys/fs/fuse/connections";

/**
 * How long a view gets to say it is mounted. One that has not is killed, so
 * the helper fails rather than wait on it with nothing recorded.
 */
const MOUNT_WINDOW_MS = 30_000;

/**
 * The first build can take minutes. Done by `playpen start` rather than the
 * helper: a second start waits on an earlier helper whose VM reads stopped
 * for only `STOPPED_WINDOW_MS` (fence.ts), and a failed build is said in the
 * terminal rather than only in helper.log.
 */
export async function prepareView(): Promise<void> {
	await buildFuseview();
}

export async function startView(
	sandbox: string,
	project: string,
	masked: readonly string[],
): Promise<View> {
	const binary = await fuseviewBinary();
	const paths = viewPaths(sandbox);
	await unmountLeftover(paths.mount);
	await mkdir(paths.mount, { recursive: true, mode: 0o700 });
	// Detached and its own process group, so it outlives a helper that is
	// killed, as the VM does; the next helper adopts it. Its stderr is the
	// helper's, helper.log. `isFuseviewFor` reads this argv.
	const child = spawn(binary, [project, paths.mount, ...masked], {
		detached: true,
		stdio: ["ignore", "pipe", "inherit"],
	});
	await mounted(child);
	const identity = child.pid === undefined ? null : await owner(child.pid);
	if (identity === null) throw new Error("fuseview exited once it was mounted");
	const mount = await mountAt(paths.mount);
	if (mount === undefined) {
		child.kill();
		throw new Error(
			`fuseview said ready, but nothing is mounted at ${paths.mount}`,
		);
	}
	const record = {
		...identity,
		masked: [...masked],
		connection: mount.minor,
		version: FUSEVIEW_VERSION,
	};
	await writeViewRecord(sandbox, record);
	return viewOf(sandbox, record);
}

export async function liveView(sandbox: string): Promise<View | undefined> {
	const record = await readViewRecord(sandbox);
	if (record === undefined || !(await isLive(record))) return undefined;
	return viewOf(sandbox, record);
}

/**
 * Read from mountinfo, which a dead or hung mount does not block. The mount
 * must be the recorded view's own connection: a record its dead view left is
 * not paired with a new view mounted since, which has yet to record itself.
 */
export async function mountedView(sandbox: string): Promise<View | undefined> {
	const record = await readViewRecord(sandbox);
	if (record === undefined) return undefined;
	if (!(await holdsMount(sandbox, record.connection))) return undefined;
	return viewOf(sandbox, record);
}

/**
 * Found from mountinfo and /proc alone: whatever is mounted at the mountpoint,
 * and every fuseview serving it.
 */
export async function unrecordedView(
	sandbox: string,
): Promise<ViewControl | undefined> {
	const mountpoint = viewPaths(sandbox).mount;
	const mount = await mountAt(mountpoint);
	const servers = await processesWhere((argv) =>
		isFuseviewFor(argv, mountpoint),
	);
	if (mount === undefined && servers.length === 0) return undefined;
	return controlOf(sandbox, { servers, connection: mount?.minor });
}

/**
 * Whether an argv is a fuseview serving `mountpoint`, whichever version: every
 * binary playpen has run is named `fuseview-<version>`, and `startView` gives
 * it the mountpoint second.
 */
export function isFuseviewFor(
	argv: readonly string[],
	mountpoint: string,
): boolean {
	return (
		basename(argv[0] ?? "").startsWith("fuseview-") && argv[2] === mountpoint
	);
}

/**
 * Resolves on fuseview's `ready`, and lets go of it then: nothing more comes
 * on its stdout, and the helper must be able to exit while it runs.
 */
function mounted(child: ChildProcess): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(
				new Error(
					`fuseview did not mount the view within ${MOUNT_WINDOW_MS / 1000}s`,
				),
			);
			child.kill("SIGKILL");
		}, MOUNT_WINDOW_MS);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code, signal) => {
			clearTimeout(timer);
			reject(
				new Error(
					`fuseview exited ${code ?? signal} before the view was mounted`,
				),
			);
		});
		if (child.stdout === null) return;
		const lines = createInterface({ input: child.stdout });
		lines.on("line", (line) => {
			if (line !== "ready") return;
			clearTimeout(timer);
			lines.close();
			child.stdout?.destroy();
			child.unref();
			resolve();
		});
	});
}

async function holdsMount(
	sandbox: string,
	connection: number,
): Promise<boolean> {
	return (await mountAt(viewPaths(sandbox).mount))?.minor === connection;
}

/**
 * A view's processes and its FUSE connection: from its record, or, for a
 * view found without one, any number of processes and no connection when
 * nothing is mounted.
 */
interface Served {
	servers: Owner[];
	connection: number | undefined;
}

function viewOf(sandbox: string, record: ViewRecord): View {
	return {
		path: viewPaths(sandbox).mount,
		masked: record.masked,
		version: record.version,
		...controlOf(sandbox, {
			servers: [record],
			connection: record.connection,
		}),
	};
}

function controlOf(sandbox: string, served: Served): ViewControl {
	return {
		alive: async () =>
			(await Promise.all(served.servers.map(isLive))).includes(true),
		probe: () => probe(viewPaths(sandbox).mount),
		kill: () => kill(sandbox, served),
		stop: () => stop(sandbox, served),
	};
}

/**
 * What `stat` says, in the C locale, when the kernel finds a FUSE connection
 * gone: its view died (ENOTCONN), or it was aborted (ECONNABORTED). Any other
 * failure is not the view's answer, and a slow view gives none.
 */
const CONNECTION_GONE = [
	"Transport endpoint is not connected",
	"Software caused connection abort",
];

/**
 * Unreferenced, so a stat that never returns from a hung view does not hold
 * this process open once it is otherwise done.
 */
function probe(mountpoint: string): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const child = spawn("stat", ["--file-system", mountpoint], {
			env: { ...process.env, LC_ALL: "C" },
			stdio: ["ignore", "ignore", "pipe"],
		});
		child.unref();
		const stderr = child.stderr;
		if (stderr === null) {
			reject(new Error("stat: no stderr pipe was created"));
			return;
		}
		(stderr as Socket).unref();
		let said = "";
		stderr.setEncoding("utf8");
		stderr.on("data", (chunk: string) => {
			said += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(true);
			else if (CONNECTION_GONE.some((text) => said.includes(text)))
				resolve(false);
			else reject(new Error(said.trim() || `stat exited ${code}`));
		});
	});
}

/**
 * The connection is aborted only while this view's mount still holds it: once
 * it is unmounted its number goes to the next mount, so aborting it again
 * could cut off someone else's.
 */
async function kill(sandbox: string, served: Served): Promise<void> {
	const { connection } = served;
	if (connection !== undefined && (await holdsMount(sandbox, connection)))
		await abort(connection);
	await Promise.all(
		served.servers.map((server) => signalled(server, "SIGKILL")),
	);
}

/**
 * fusectl is not always mounted; without it the kill alone has to free what
 * waits on the view.
 */
async function abort(connection: number): Promise<void> {
	if ((await mountAt(FUSE_CONNECTIONS)) === undefined) {
		console.error(
			`${FUSE_CONNECTIONS} is not mounted, so the view is killed without aborting its connection`,
		);
		return;
	}
	const file = join(FUSE_CONNECTIONS, String(connection), "abort");
	await writeFile(file, "1").catch((err: unknown) =>
		console.error(`cannot abort the view's connection: ${err}`),
	);
}

/** SIGTERM unmounts the view. One that has not gone in time is killed. */
async function stop(sandbox: string, served: Served): Promise<void> {
	await Promise.all(
		served.servers.map(async (server) => {
			if (!(await signalled(server, "SIGTERM")))
				await signalled(server, "SIGKILL");
		}),
	);
	await unmountLeftover(viewPaths(sandbox).mount);
	await writeViewRecord(sandbox, undefined);
}

/**
 * A view that was killed, or died, leaves its mount behind disconnected, and
 * then every call at the mountpoint, mkdir's included, fails with ENOTCONN. It
 * is unmounted lazily so the next view can mount at the same place. Read from
 * mountinfo, which a dead mount does not block.
 */
async function unmountLeftover(mountpoint: string): Promise<void> {
	if ((await mountAt(mountpoint)) === undefined) return;
	const lazy = await capture("fusermount3", ["-u", "-z", mountpoint]);
	if (lazy.code !== 0) console.error(lazy.stderr.trim());
}

/** Whether the view was gone, or went within the window after `signal`. */
async function signalled(
	server: Owner,
	signal: NodeJS.Signals,
): Promise<boolean> {
	if (!(await isLive(server))) return true;
	try {
		process.kill(server.pid, signal);
	} catch {
		// Gone between the check and the signal.
	}
	const deadline = Date.now() + STOP_WINDOW_MS;
	while (await isLive(server)) {
		if (Date.now() > deadline) return false;
		await sleep(100);
	}
	return true;
}
