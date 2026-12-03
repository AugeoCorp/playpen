import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, unlink } from "node:fs/promises";
import { createInterface } from "node:readline";
import { isLive, owner } from "../session/proc.ts";
import { type CaptureResult, capture } from "../sh.ts";
import { sleep } from "../time.ts";
import { buildFuseview, fuseviewBinary } from "./build.ts";
import {
	readViewRecord,
	type View,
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

/**
 * How long a view gets to say it is mounted. One that has not is killed, so
 * the helper fails rather than wait on it with nothing recorded.
 */
const MOUNT_WINDOW_MS = 30_000;

/**
 * The first build can take minutes. Done by `playpen start` rather than the
 * helper, which is detached and records itself only once its view serves: a
 * start interrupted mid-build would leave a helper no later start could see,
 * and a second one would take its view away as the VM boots.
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
	// A view that was killed leaves its mount behind disconnected, and then
	// every call at the mountpoint, mkdir's included, fails with ENOTCONN.
	// Nothing is mounted there on most starts, so a failure here says nothing.
	await unmountLazily(paths.mount).catch(() => {});
	await mkdir(paths.mount, { recursive: true, mode: 0o700 });
	// Detached and its own process group, so it outlives a helper that is
	// killed, as the VM does; the next helper adopts it. Its stderr is the
	// helper's, helper.log.
	const child = spawn(binary, [project, paths.mount, ...masked], {
		detached: true,
		stdio: ["ignore", "pipe", "inherit"],
	});
	await mounted(child);
	const identity = child.pid === undefined ? null : await owner(child.pid);
	if (identity === null) throw new Error("fuseview exited once it was mounted");
	const record = { ...identity, masked: [...masked] };
	await writeViewRecord(sandbox, record);
	return viewOf(sandbox, record);
}

export async function liveView(sandbox: string): Promise<View | undefined> {
	const record = await readViewRecord(sandbox);
	if (record === undefined || !(await isLive(record))) return undefined;
	return viewOf(sandbox, record);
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

function viewOf(sandbox: string, record: ViewRecord): View {
	return {
		path: viewPaths(sandbox).mount,
		masked: record.masked,
		stop: () => stop(sandbox, record),
	};
}

/**
 * SIGTERM unmounts the view. One that has not gone in time is killed, which
 * leaves its mount behind disconnected, and that is unmounted here so the
 * next view can mount at the same place.
 */
async function stop(sandbox: string, record: ViewRecord): Promise<void> {
	const paths = viewPaths(sandbox);
	if (!(await signalled(record, "SIGTERM"))) {
		await signalled(record, "SIGKILL");
		const lazy = await unmountLazily(paths.mount);
		if (lazy.code !== 0) console.error(lazy.stderr.trim());
	}
	await unlink(paths.record).catch(() => {});
}

function unmountLazily(mount: string): Promise<CaptureResult> {
	return capture("fusermount3", ["-u", "-z", mount]);
}

/** Whether the view was gone, or went within the window after `signal`. */
async function signalled(
	record: ViewRecord,
	signal: NodeJS.Signals,
): Promise<boolean> {
	if (!(await isLive(record))) return true;
	try {
		process.kill(record.pid, signal);
	} catch {
		// Gone between the check and the signal.
	}
	const deadline = Date.now() + STOP_WINDOW_MS;
	while (await isLive(record)) {
		if (Date.now() > deadline) return false;
		await sleep(100);
	}
	return true;
}
