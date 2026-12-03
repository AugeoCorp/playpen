import assert from "node:assert/strict";
import {
	type FileHandle,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { baseImage } from "../image/base.ts";
import {
	type ImageOptions,
	imageHash,
	type ProjectMount,
} from "../image/render.ts";
import { rewriteConfig } from "../lima/client.ts";
import type { Policy, PortForward } from "../network/policy.ts";
import { readRecord } from "../record.ts";
import { FUSEVIEW_VERSION } from "../share/build.ts";
import { readViewRecord, VIEW_PROBE_TIMEOUT_MS } from "../share/view.ts";
import { baseInstanceName, isBaseInstance } from "./identity.ts";
import type { Sandbox } from "./lifecycle.ts";

/** Every call the sandbox makes into the guest, in order. */
const calls: string[] = [];
/** `mock.module` refuses a second mock of the same specifier, so behaviour that
 * varies per test has to live here rather than in the fake. */
let maskExit = 0;
let historyMounted = true;
/** The clone's lima.yaml as a reader opened it before playpen filled it in. */
let heldLimaYaml: FileHandle | null = null;
let limaHome = "";
/** Whether the fake has been cloned into existence yet, so `stop` has something to stop. */
let exists = false;
/** What the fake reports for an instance that exists; a test stops it. */
let status: "Running" | "Stopped" | "Broken" = "Running";
/** Whether the VM stops once start has first read its status, as one shut down from inside would. */
let stopsOnceRead = false;
/** The policy the sandbox was brought up behind, as the fence was handed it. */
let fencedWith: Policy | null = null;
const GIB = 2 ** 30;
/** What Lima reports for the instance, in bytes. A clone has the base's 8 GiB. */
let instanceMemory = 8 * GIB;
/** What the fake fence reports for a running VM; a test overrides it. */
let fenceState:
	| "sealed"
	| "sealed-no-egress"
	| "sealed-no-gatekeeper"
	| "unsealed" = "sealed";
/** Whether the fake helper says the guest reached the gatekeeper. */
let helperEgress = true;
/** The ports the fake helper says nothing could listen on in the guest. */
let helperUnbound: PortForward[] = [];
/** Whether the fake fence has been brought up already in this test. */
let fenced = false;
/**
 * Whether an interrupted start left its helper booting the VM, from the
 * lima.yaml Lima had already read: the VM reads Stopped until the fence,
 * waiting for that helper, finds it up.
 */
let earlierHelperBooting = false;
/** When start built the view, if it did. */
let viewBuilt: "before the fence" | "after the fence" | undefined;
/** The masks of the view the fake says is running, if one is. */
let viewMasks: string[] | undefined;
/** The fuseview version that view's record holds, if it holds one. */
let viewVersion: number | undefined;
/** Why the fake cannot prepare a view, if it cannot: no Go, or macOS. */
let viewUnpreparable: string | undefined;
/** Whether a network helper runs for the sandbox. */
let helperRunning = true;
/** Whether the VM's qemu process runs, whatever Lima can say about it. */
let qemuUp = false;
/**
 * How the view a dead helper left mounted fares, if one is left: one that is
 * `disconnected` still runs, but its stat finds the connection gone; one that
 * `dies while probed` is running when the probe starts.
 */
let leftView:
	| "answers"
	| "exited"
	| "hung"
	| "disconnected"
	| "dies while probed"
	| undefined;
/** Whether the view that dies while probed has died yet. */
let leftViewDied = false;
/**
 * How the view found at the mountpoint without its record fares, if one is
 * found: playpen looks only when it cannot read the sandbox's records.
 */
let foundView: "answers" | "hung" | undefined;
/** Another sandbox, whose helper is dead and whose view was left hung. */
const OTHER = "other-0123abcd";
let otherViewHung = false;
/**
 * Whether that view's mount is still at the mountpoint. Lima's inspect stats
 * every mount's location, so while a dead one is there Lima cannot read the VM.
 */
let deadMount = false;

/** Every yes-or-no question put to the user, and the answer each one gets. */
const asked: string[] = [];
let answer = false;

mock.module("../prompt.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		async confirm(question: string) {
			asked.push(question);
			return answer;
		},
	},
});

/** The view found without a record: hung, as `otherViewHung` says, for the other sandbox. */
function unrecordedView(sandbox: string) {
	const fares = sandbox === OTHER ? otherViewHung && "hung" : foundView;
	if (!fares) return undefined;
	return {
		alive: async () => true,
		// Never answers while hung.
		probe: async () => (fares === "hung" ? new Promise(() => {}) : true),
		kill: async () => {
			calls.push("abort and kill the found view");
		},
		stop: async () => {
			calls.push("stop the found view");
			foundView = undefined;
		},
	};
}

mock.module("../share/platform.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		async prepareView() {
			if (viewUnpreparable !== undefined) throw new Error(viewUnpreparable);
			viewBuilt = fenced ? "after the fence" : "before the fence";
		},
		unrecordedView: async (sandbox: string) => unrecordedView(sandbox),
		// Both read the real view.json first, as the real ones do, so one that
		// another playpen wrote is refused.
		async mountedView(sandbox: string) {
			await readViewRecord(sandbox);
			if (sandbox === OTHER)
				return otherViewHung
					? {
							alive: async () => true,
							probe: () => new Promise(() => {}),
						}
					: undefined;
			return leftView === undefined
				? undefined
				: {
						alive: async () => leftView !== "exited" && !leftViewDied,
						// Never answers while hung.
						probe: async () => {
							if (leftView === "hung") return new Promise(() => {});
							if (leftView === "dies while probed") leftViewDied = true;
							return leftView === "answers";
						},
						kill: async () => {
							calls.push("abort and kill the view");
						},
						stop: async () => {
							calls.push("unmount the view");
							deadMount = false;
						},
					};
		},
		async liveView(sandbox: string) {
			await readViewRecord(sandbox);
			return viewMasks === undefined
				? undefined
				: {
						path: "/data/share/mount",
						masked: viewMasks,
						version: viewVersion,
						stop: async () => {
							calls.push("stop the view");
						},
					};
		},
	},
});

/** What the real fence does on finding an earlier helper booting the VM: waits until it is up. */
function adoptEarlierBoot(): void {
	if (!earlierHelperBooting) return;
	earlierHelperBooting = false;
	status = "Running";
	fenced = true;
	calls.push("adopt the earlier helper's VM");
}

mock.module("../network/fence.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		fenceStatus: async () => (exists ? fenceState : "stopped"),
		async settledFenceStatus() {
			adoptEarlierBoot();
			return exists ? fenceState : "stopped";
		},
		qemuRunning: async () => qemuUp,
		// Reads the real helper.json first, as the real one does, so one that
		// another playpen wrote is refused.
		async liveHelper(sandbox: string) {
			await readRecord(helperRecordOf(sandbox), z.unknown());
			return helperRunning && sandbox !== OTHER
				? {
						pid: 1,
						start: "1",
						boot: "b",
						gatekeeperPort: 1080,
						ready: true,
						egress: helperEgress,
						unboundPorts: helperUnbound,
						policy: "1:2",
					}
				: undefined;
		},
		clearFence: async () => {
			calls.push("clear the fence");
		},
		// Like the real one: the policy is written whatever state the fence is
		// in, and a sandbox that is already up behind a gatekeeper is left where
		// it is rather than started a second time.
		async bringUp(opts: { policy: Policy }) {
			fencedWith = opts.policy;
			adoptEarlierBoot();
			const up = fenceState === "sealed" || fenceState === "sealed-no-egress";
			if (fenced && up) {
				calls.push("leave the fence alone");
				return;
			}
			fenced = true;
			calls.push("start behind the gatekeeper");
		},
	},
});

mock.module("../lima/client.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		isRunning: (i: { status: string } | null) => i?.status === "Running",
		isStopped: (i: { status: string }) => i.status === "Stopped",
		names: async () => [baseInstanceName(imageHash(baseImage), "2026-09-16")],
		// The real one: it edits the file these tests read back.
		rewriteConfig,
		async get(name: string) {
			// The base is baked and stopped for good.
			if (isBaseInstance(name)) return null;
			if (deadMount)
				throw new Error("limactl list: transport endpoint is not connected");
			if (!exists) return null;
			const read = { name, status, memory: instanceMemory };
			if (stopsOnceRead) status = "Stopped";
			return read;
		},
		readConfig: async (name: string) =>
			readFile(join(limaHome, name, "lima.yaml"), "utf8").catch(
				() => undefined,
			),
		stop: async (_name: string, force = false) => {
			calls.push(force ? "force stop" : "stop");
			status = "Stopped";
			fenced = false;
			qemuUp = false;
		},
		remove: async () => {
			calls.push("delete the VM");
		},
		async setMemory(name: string, gib: number) {
			calls.push(`set memory to ${gib}GiB`);
			instanceMemory = gib * GIB;
			const path = join(limaHome, name, "lima.yaml");
			const yaml = await readFile(path, "utf8").catch(() => undefined);
			if (yaml !== undefined)
				await writeFile(path, `${asLimaEdits(JSON.parse(yaml))}\n`, "utf8");
		},
		async clone(_source: string, target: string) {
			instanceMemory = 8 * GIB;
			exists = true;
			await mkdir(join(limaHome, target), { recursive: true });
			const path = join(limaHome, target, "lima.yaml");
			await writeFile(path, '{"mounts": []}\n', "utf8");
			heldLimaYaml = await open(path, "r");
		},
		async runScript(_instance: string, script: string) {
			const step = guestStep(script);
			calls.push(step);
			if (step === "ready ~/.claude")
				return historyMounted
					? { code: 0, stdout: "", stderr: "" }
					: {
							code: 1,
							stdout: "",
							stderr: "projects is not mounted from the host",
						};
			return { code: maskExit, stdout: "", stderr: "mask script failed" };
		},
		async shell(_i: string, _w: string, command: readonly string[]) {
			calls.push(`run ${command[2]}`);
			return 0;
		},
	},
});

/**
 * How `limactl edit` (Lima 2.2.0) re-emits a lima.yaml written as JSON: one
 * line, a space after each colon and comma, keys in the same order.
 */
function asLimaEdits(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(asLimaEdits).join(", ")}]`;
	if (typeof value === "object" && value !== null)
		return `{${Object.entries(value)
			.map(([key, field]) => `${JSON.stringify(key)}: ${asLimaEdits(field)}`)
			.join(", ")}}`;
	return JSON.stringify(value);
}

function guestStep(script: string): string {
	if (script.includes('"$HOME/.claude"')) return "ready ~/.claude";
	if (script.includes("mount --bind")) return "apply masks";
	return "other";
}

async function sandboxFor(
	t: TestContext,
	config: string,
	directory = "project",
): Promise<{ sb: Sandbox; run: () => Promise<unknown> }> {
	const root = await mkdtemp(join(tmpdir(), "playpen-lifecycle-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const project = join(root, directory);
	await mkdir(project, { recursive: true });
	await writeFile(join(project, "playpen.config.js"), config, "utf8");

	const before = {
		xdg: process.env.XDG_DATA_HOME,
		lima: process.env.LIMA_HOME,
	};
	process.env.XDG_DATA_HOME = join(root, "data");
	limaHome = join(root, "lima");
	process.env.LIMA_HOME = limaHome;
	calls.length = 0;
	exists = false;
	fencedWith = null;
	instanceMemory = 8 * GIB;
	fenceState = "sealed";
	helperEgress = true;
	helperUnbound = [];
	fenced = false;
	earlierHelperBooting = false;
	status = "Running";
	stopsOnceRead = false;
	asked.length = 0;
	answer = false;
	viewMasks = undefined;
	viewVersion = undefined;
	viewBuilt = undefined;
	viewUnpreparable = undefined;
	helperRunning = true;
	qemuUp = false;
	leftView = undefined;
	leftViewDied = false;
	foundView = undefined;
	otherViewHung = false;
	deadMount = false;
	t.after(async () => {
		process.env.XDG_DATA_HOME = before.xdg;
		process.env.LIMA_HOME = before.lima;
		maskExit = 0;
		historyMounted = true;
		await heldLimaYaml?.close();
		heldLimaYaml = null;
	});

	const { ensureRunning, identify } = await import("./lifecycle.ts");
	const { readConfigGraph } = await import("./configgraph.ts");
	const { pinConfig } = await import("./trust.ts");

	const sb = await identify(project);
	// Approved up front; the trust prompt is not what these test.
	await pinConfig(
		sb.sandbox,
		await readConfigGraph(project, "playpen.config.js"),
	);
	return { sb, run: () => ensureRunning(sb) };
}

/** pid 1 always exists, so this is a second attached session without one. */
async function anotherSessionAttaches(sandbox: string): Promise<void> {
	const { owner } = await import("./proc.ts");
	const init = await owner(1);
	const dir = join(
		process.env.XDG_DATA_HOME ?? "",
		"playpen",
		"leases",
		sandbox,
	);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "1"), JSON.stringify(init), "utf8");
}

const BOTH = 'export default { masked: ["node_modules"], setup: ["npm ci"] };';

async function limaMounts(sb: Sandbox): Promise<unknown> {
	const yaml = await readFile(join(limaHome, sb.instance, "lima.yaml"), "utf8");
	return (JSON.parse(yaml) as { mounts: unknown }).mounts;
}

function historyDirOf(sb: Sandbox): string {
	return join(
		process.env.XDG_DATA_HOME ?? "",
		"playpen",
		"history",
		sb.sandbox,
	);
}

function shareDirOf(sb: Sandbox): string {
	return join(process.env.XDG_DATA_HOME ?? "", "playpen", "share", sb.sandbox);
}

function helperRecordOf(sandbox: string): string {
	return join(
		process.env.XDG_DATA_HOME ?? "",
		"playpen",
		"net",
		sandbox,
		"helper.json",
	);
}

test("a new sandbox mounts its own host directory, writable, over the guest's ~/.claude/projects, with the guest's modes and owners kept in xattrs there but not in the project", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	assert.deepEqual(await limaMounts(sb), [
		{
			location: join(shareDirOf(sb), "mount"),
			mountPoint: sb.cwd,
			writable: true,
		},
		{
			location: historyDirOf(sb),
			mountPoint: "{{.Home}}/.claude/projects",
			writable: true,
			"9p": { securityModel: "mapped-xattr" },
		},
	]);
});

const NO_MASKS = 'export default { setup: ["npm ci"] };';

/** The project's own share: the first of the clone's mounts. */
async function limaProjectShare(sb: Sandbox): Promise<unknown> {
	return ((await limaMounts(sb)) as unknown[])[0];
}

/** What start asked the network helper to mount, or undefined for nothing. */
async function viewRequested(sb: Sandbox): Promise<unknown> {
	const raw = await readFile(join(shareDirOf(sb), "share.json"), "utf8").catch(
		() => undefined,
	);
	return raw === undefined ? undefined : JSON.parse(raw);
}

/** Where the sandbox's masking view is shown in the guest: at the project's path. */
function viewShareOf(sb: Sandbox): ProjectMount {
	return { location: join(shareDirOf(sb), "mount"), mountPoint: sb.cwd };
}

/**
 * The template the sandbox was made from, as written when its project was
 * shared from `mount`. The config itself cannot change here: a config is
 * imported once per process, so a test sets what the sandbox was made with.
 */
async function madeWith(
	sb: Sandbox,
	mount: ProjectMount,
	image: Partial<ImageOptions> = {},
): Promise<void> {
	const { defaults } = await import("../config.ts");
	const { render, serialize } = await import("../image/render.ts");
	const made = render(baseImage, { ...defaults, ...image, mount });
	const dir = join(process.env.XDG_DATA_HOME ?? "", "playpen", "templates");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, `${sb.sandbox}.yaml`),
		`${serialize(made)}\n`,
		"utf8",
	);
}

/**
 * A stopped sandbox made with its project shared from `mount`, its lima.yaml
 * as `limactl edit` leaves it rather than as playpen wrote it: one line, with a
 * space after each colon and comma.
 */
async function stoppedSharing(sb: Sandbox, mount: ProjectMount): Promise<void> {
	await madeWith(sb, mount);
	await mkdir(join(limaHome, sb.instance), { recursive: true });
	const mounts = [
		{ ...mount, writable: true },
		{ location: historyDirOf(sb), writable: true },
	];
	await writeFile(
		join(limaHome, sb.instance, "lima.yaml"),
		`{"mounts": [${mounts.map(limaSpaced).join(", ")}]}\n`,
		"utf8",
	);
	exists = true;
	status = "Stopped";
}

function limaSpaced(entry: Record<string, unknown>): string {
	const fields = Object.entries(entry).map(
		([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
	);
	return `{${fields.join(", ")}}`;
}

async function limaYamlOf(sb: Sandbox): Promise<string> {
	return readFile(join(limaHome, sb.instance, "lima.yaml"), "utf8");
}

test("a new sandbox with masks shares its masking view at the project's own path, so the guest never reads a masked path", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		location: join(shareDirOf(sb), "mount"),
		mountPoint: sb.cwd,
		writable: true,
	});
});

test("a new sandbox with no masks shares the project itself, at the same path", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		location: sb.cwd,
		writable: true,
	});
});

test("a sandbox with masks asks its network helper for a view of the project masking them", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	assert.deepEqual(await viewRequested(sb), {
		project: sb.cwd,
		masked: ["node_modules"],
	});
});

test("a sandbox with no masks asks its network helper for no view", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await run();
	assert.equal(await viewRequested(sb), undefined);
});

test("a stopped sandbox whose project gains its first mask has its share moved onto the masking view, with no rebuild", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		...viewShareOf(sb),
		writable: true,
	});
	assert.deepEqual(asked, []);
});

test("a stopped sandbox whose share moved onto the masking view asks its network helper for the view", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(await viewRequested(sb), {
		project: sb.cwd,
		masked: ["node_modules"],
	});
});

test("a stopped sandbox whose share moves says so", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"the sandbox now shares the project through its masking view",
		),
		lines.join("\n"),
	);
});

test("a stopped sandbox whose masking view cannot be prepared keeps its lima.yaml, rather than being left half-edited", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	viewUnpreparable = "cannot build the masking view: go build exited 1";
	const before = await limaYamlOf(sb);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), {
		message: "cannot build the masking view: go build exited 1",
	});
	assert.equal(await limaYamlOf(sb), before);
	assert.deepEqual(calls, [], "the sandbox was started");
});

test("a stopped sandbox whose project loses its last mask has its share moved back to the project, with no rebuild", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await stoppedSharing(sb, viewShareOf(sb));
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		location: sb.cwd,
		writable: true,
	});
	assert.deepEqual(asked, []);
});

test("a running sandbox whose masking view is gone and whose project lost its last mask is stopped, then boots sharing the project directly", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await stoppedSharing(sb, viewShareOf(sb));
	status = "Running";
	helperRunning = false;
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(calls.slice(0, 2), [
		"force stop",
		"start behind the gatekeeper",
	]);
	assert.deepEqual(await limaProjectShare(sb), {
		location: sb.cwd,
		writable: true,
	});
	assert.equal(await viewRequested(sb), undefined);
});

test("a stopped sandbox whose project path is full of regex characters and a quote has its share moved onto the masking view", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH, '[a]+(b)?*.{c}|^$"');
	await stoppedSharing(sb, { location: sb.cwd });
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		...viewShareOf(sb),
		writable: true,
	});
});

test("a stopped sandbox whose lima.yaml is still as playpen wrote it, compact, has its share moved onto the masking view", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	const mounts = [
		{ location: sb.cwd, writable: true },
		{ location: historyDirOf(sb), writable: true },
	];
	await writeFile(
		join(limaHome, sb.instance, "lima.yaml"),
		`${JSON.stringify({ mounts })}\n`,
		"utf8",
	);
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		...viewShareOf(sb),
		writable: true,
	});
});

test("a stopped sandbox whose share cannot be moved onto the masking view is not started", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	await writeFile(
		join(limaHome, sb.instance, "lima.yaml"),
		`{"mounts": [{"location": ${JSON.stringify(sb.cwd)}, "writable": false}]}\n`,
		"utf8",
	);
	t.mock.method(console, "error", () => {});
	await assert.rejects(
		run(),
		/could not share the project through its masking view, so the sandbox was not started: .* has 0 project share to move, expected 1\n {2}rebuild it: playpen remove --yes && playpen start/,
	);
	assert.ok(!calls.includes("start behind the gatekeeper"), calls.join("\n"));
});

test("a stopped sandbox whose share cannot be moved back to the project still starts, sharing its masking view with nothing masked", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await stoppedSharing(sb, viewShareOf(sb));
	await writeFile(
		join(limaHome, sb.instance, "lima.yaml"),
		`{"mounts": [${limaSpaced({ ...viewShareOf(sb), writable: true })}, ${limaSpaced({ ...viewShareOf(sb), writable: true })}]}\n`,
		"utf8",
	);
	t.mock.method(console, "error", () => {});
	await run();
	assert.ok(calls.includes("start behind the gatekeeper"), calls.join("\n"));
	assert.deepEqual(await viewRequested(sb), { project: sb.cwd, masked: [] });
});

test("a stopped sandbox whose share cannot be moved back to the project warns that it still shares its masking view", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await stoppedSharing(sb, viewShareOf(sb));
	await writeFile(
		join(limaHome, sb.instance, "lima.yaml"),
		`{"mounts": [${limaSpaced({ ...viewShareOf(sb), writable: true })}, ${limaSpaced({ ...viewShareOf(sb), writable: true })}]}\n`,
		"utf8",
	);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.match(
		lines,
		/^warning: could not share the project directly, so it stays shared through its masking view, with nothing masked: .* has 2 project share to move, expected 1\n {2}rebuild it to share the project directly: playpen remove --yes && playpen start$/m,
	);
});

test("a stopped sandbox whose template changed in more than its share is offered a rebuild", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	await madeWith(sb, { location: sb.cwd }, { disk: "30GiB" });
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(asked, [
		"  rebuild it now? ~10s, discards packages and masked dirs [y/N] ",
	]);
});

test("an accepted rebuild deletes nothing when the new sandbox's view cannot be prepared, so there is still a sandbox to start", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	await madeWith(sb, { location: sb.cwd });
	answer = true;
	viewUnpreparable = "cannot build the masking view: go build exited 1";
	calls.length = 0;
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), {
		message: "cannot build the masking view: go build exited 1",
	});
	assert.deepEqual(calls, [], "the old sandbox was touched");
});

test("a masked entry that cannot be honoured stops start, naming it and why, rather than sharing it", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { masked: ["secrets/*", "/home/x/.env", ".env"] };',
	);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), {
		message:
			'cannot honour these `masked` entries, so the guest would read them: "secrets/*", "/home/x/.env"\n' +
			"  each entry must be one path inside the project, relative to it: no leading /, no .., no globs, no leading or trailing spaces",
	});
	assert.deepEqual(calls, [], "the sandbox was started");
});

test("a running sandbox whose project gains its first mask keeps sharing the project itself until it restarts, with no rebuild offered", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	status = "Running";
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		location: sb.cwd,
		writable: true,
	});
	assert.deepEqual(asked, []);
});

test("a broken masked sandbox still sharing the project itself is not booted, and its lima.yaml is left alone, since its guest may still be up", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	status = "Broken";
	const before = await limaYamlOf(sb);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), {
		message:
			"this sandbox shares the project directly, so its masked paths would be readable\n" +
			"  rebuild it: playpen remove --yes && playpen start",
	});
	assert.deepEqual(calls, [], "the sandbox was started");
	assert.equal(await limaYamlOf(sb), before);
});

/** Started again while it runs, sharing the project directly though its config masks paths. */
async function runningWithDirectShare(
	t: TestContext,
): Promise<{ sb: Sandbox; said: string }> {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	status = "Running";
	const error = t.mock.method(console, "error", () => {});
	await run();
	return {
		sb,
		said: error.mock.calls.map((c) => String(c.arguments[0])).join("\n"),
	};
}

test("a running masked sandbox still sharing the project itself keeps running, warning that the guest can read its masked paths until it restarts", async (t) => {
	const { said } = await runningWithDirectShare(t);
	assert.match(
		said,
		/^warning: this sandbox shares the project directly, so the guest can read its masked paths\n {2}restart it to share them masked: playpen stop && playpen start$/m,
	);
});

test("a running masked sandbox still sharing the project itself still names its masks to its network helper, which refuses to boot it should it stop", async (t) => {
	const { sb } = await runningWithDirectShare(t);
	assert.deepEqual(await viewRequested(sb), {
		project: sb.cwd,
		masked: ["node_modules"],
	});
});

test("a masked sandbox still sharing the project itself that stops while its config loads has its share moved onto the masking view before it boots", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	status = "Running";
	stopsOnceRead = true;
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(await limaProjectShare(sb), {
		...viewShareOf(sb),
		writable: true,
	});
	assert.ok(fenced, "the sandbox was not started");
});

test("a stopped sandbox whose interrupted start's helper is still booting it keeps its lima.yaml, which Lima may already have read, and warns once it is up on the project itself", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, { location: sb.cwd });
	earlierHelperBooting = true;
	const before = await limaYamlOf(sb);
	const said = t.mock.method(console, "error", () => {});
	await run();
	assert.equal(await limaYamlOf(sb), before);
	assert.match(
		said.mock.calls.map((c) => String(c.arguments[0])).join("\n"),
		/^warning: this sandbox shares the project directly, so the guest can read its masked paths$/m,
	);
});

test("a stopped masked sandbox whose only mount of the view's path is read-only is taken to share the project directly, and has its share moved", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await mkdir(join(limaHome, sb.instance), { recursive: true });
	await writeFile(
		join(limaHome, sb.instance, "lima.yaml"),
		`{"mounts": ${JSON.stringify([
			{ location: sb.cwd, writable: true },
			{ location: join(shareDirOf(sb), "mount"), writable: false },
		])}}\n`,
		"utf8",
	);
	exists = true;
	status = "Stopped";
	const said = t.mock.method(console, "error", () => {});
	await run();
	assert.ok(
		said.mock.calls.some(
			(c) =>
				c.arguments[0] ===
				"the sandbox now shares the project through its masking view",
		),
	);
});

test("a start that attaches to a sandbox running an older masking view warns and attaches", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	viewVersion = 0;
	viewBuilt = undefined;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.deepEqual(
		[lines.filter((line) => line.includes("masking view")), viewBuilt],
		[
			[
				"warning: this sandbox runs an older masking view; `playpen stop && playpen start` to pick up the new one",
			],
			undefined,
		],
	);
});

test("a start that attaches to a sandbox whose view record predates versions says nothing of it", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	viewVersion = undefined;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.deepEqual(
		lines.filter((line) => line.includes("masking view")),
		[],
	);
});

test("a start that attaches to a sandbox running the masking view this playpen expects says nothing of it", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	viewVersion = FUSEVIEW_VERSION;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.deepEqual(
		lines.filter((line) => line.includes("masking view")),
		[],
	);
});

test("a running sandbox whose view masks other paths says the change takes a restart", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = [".env"];
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"`masked` changed; the running sandbox takes it after: playpen stop && playpen start",
		),
		lines.join("\n"),
	);
});

test("a running sandbox whose view masks other paths says the change takes a restart, though the config names a path twice", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { masked: ["node_modules", "node_modules"] };',
	);
	await run();
	viewMasks = ["node_modules", ".env"];
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"`masked` changed; the running sandbox takes it after: playpen stop && playpen start",
		),
		lines.join("\n"),
	);
});

test("a running sandbox whose view masks the same paths says nothing of a restart", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.doesNotMatch(lines, /takes it after/);
});

test("a masked sandbox builds its view before its network helper starts, so no helper is left building", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	assert.equal(viewBuilt, "before the fence");
});

test("a stopped masked sandbox builds its view before its network helper starts", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	status = "Stopped";
	fenced = false;
	viewBuilt = undefined;
	await run();
	assert.equal(viewBuilt, "before the fence");
});

test("a start that attaches to a sandbox running on its view gets no view, so one that cannot be fetched or built does not stop it", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	viewBuilt = undefined;
	viewUnpreparable = "cannot build the masking view: go: not found";
	await run();
	assert.equal(viewBuilt, undefined);
});

test("a running sandbox whose masking view is gone and cannot be prepared is left running", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	viewUnpreparable = "cannot build the masking view: go: not found";
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), /cannot build the masking view/);
	assert.deepEqual(calls, []);
});

test("a sandbox with no masks builds no view", async (t) => {
	const { run } = await sandboxFor(t, NO_MASKS);
	await run();
	assert.equal(viewBuilt, undefined);
});

const MASKED_SIXTEEN =
	'export default { memory: 16, masked: ["node_modules"] };';

test("a new masked sandbox with a memory asks for its view, though setting the memory respaced Lima's mounts", async (t) => {
	const { sb, run } = await sandboxFor(t, MASKED_SIXTEEN);
	await run();
	assert.deepEqual(await viewRequested(sb), {
		project: sb.cwd,
		masked: ["node_modules"],
	});
});

test("a stopped masked sandbox whose memory respaced Lima's mounts starts through its view rather than being refused", async (t) => {
	const { sb, run } = await sandboxFor(t, MASKED_SIXTEEN);
	await run();
	await unlink(join(shareDirOf(sb), "share.json"));
	status = "Stopped";
	fenced = false;
	await run();
	assert.deepEqual(await viewRequested(sb), {
		project: sb.cwd,
		masked: ["node_modules"],
	});
});

const SIXTEEN = "export default { memory: 16 };";

test("a new sandbox gets its project's memory before it first boots", async (t) => {
	const { run } = await sandboxFor(t, SIXTEEN);
	await run();
	assert.deepEqual(
		calls.filter((c) => /memory|start/.test(c)),
		["set memory to 16GiB", "start behind the gatekeeper"],
	);
});

test("a new sandbox whose project names no memory keeps the base's", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	assert.deepEqual(
		calls.filter((c) => c.includes("memory")),
		[],
	);
});

test("a stopped sandbox is given a memory its project now names, with no rebuild, and start says so", async (t) => {
	const { run } = await sandboxFor(t, SIXTEEN);
	await run();
	calls.length = 0;
	status = "Stopped";
	fenced = false;
	instanceMemory = 8 * GIB;
	const said = t.mock.method(console, "error", () => {});
	const result = (await run()) as { created: boolean };
	assert.equal(result.created, false);
	assert.deepEqual(
		calls.filter((c) => /memory|start|delete/.test(c)),
		["set memory to 16GiB", "start behind the gatekeeper"],
	);
	assert.deepEqual(asked, []);
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes("set the sandbox's memory to 16GiB"),
		`not said in: ${lines.join(" / ")}`,
	);
});

test("a running sandbox keeps its memory, and start says what a new one takes", async (t) => {
	const { run } = await sandboxFor(t, SIXTEEN);
	await run();
	calls.length = 0;
	instanceMemory = 8 * GIB;
	const said = t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(
		calls.filter((c) => c.includes("memory")),
		[],
	);
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"memory 16GiB takes effect after: playpen stop && playpen start",
		),
		`not said in: ${lines.join(" / ")}`,
	);
});

test("a sandbox that already has its project's memory is left alone, and start says nothing of it", async (t) => {
	const { run } = await sandboxFor(t, SIXTEEN);
	await run();
	calls.length = 0;
	status = "Stopped";
	const said = t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(
		calls.filter((c) => c.includes("memory")),
		[],
	);
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.doesNotMatch(lines, /memory/);
});

test("a stopped sandbox whose project names no memory keeps the memory it has", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	status = "Stopped";
	instanceMemory = 16 * GIB;
	await run();
	assert.deepEqual(
		calls.filter((c) => c.includes("memory")),
		[],
	);
});

const SHARED = 'export default { mounts: ["../shared"] };';

/** The sibling checkout SHARED names, next to the project. */
async function sharedDir(sb: Sandbox): Promise<string> {
	const dir = join(dirname(sb.cwd), "shared");
	await mkdir(dir, { recursive: true });
	return dir;
}

async function approveMount(sb: Sandbox, path: string): Promise<void> {
	const { pinMounts } = await import("./trust.ts");
	await pinMounts(sb.sandbox, [path]);
}

test("a new sandbox mounts an approved directory read-only, at the same path in the guest", async (t) => {
	const { sb, run } = await sandboxFor(t, SHARED);
	const shared = await sharedDir(sb);
	await approveMount(sb, shared);
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual((await limaMounts(sb)) as unknown[], [
		{ location: sb.cwd, writable: true },
		{
			location: historyDirOf(sb),
			mountPoint: "{{.Home}}/.claude/projects",
			writable: true,
			"9p": { securityModel: "mapped-xattr" },
		},
		{ location: shared, writable: false },
	]);
});

test("a directory the project names but nobody approved is not mounted, and the sandbox still starts", async (t) => {
	const { sb, run } = await sandboxFor(t, SHARED);
	await sharedDir(sb);
	const said = t.mock.method(console, "error", () => {});
	const result = (await run()) as { created: boolean };
	assert.equal(result.created, true);
	assert.equal(((await limaMounts(sb)) as unknown[]).length, 2);
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.match(lines, /not mounting .*shared: it is not yet approved/);
});

test("a newline in a refused mount is shown as an escape", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { mounts: ["../gone\\n  approved"] };',
	);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls
		.map((call) => String(call.arguments[0]))
		.join("\n");
	assert.match(
		lines,
		/^warning: not mounting \.\.\/gone\\u\{a\} {2}approved: /m,
	);
});

test("a newline in an approved mount is shown as an escape when it is mounted", async (t) => {
	const { sb, run } = await sandboxFor(
		t,
		'export default { mounts: ["../shared\\n  approved"] };',
	);
	const shared = join(dirname(sb.cwd), "shared\n  approved");
	await mkdir(shared, { recursive: true });
	await approveMount(sb, shared);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls
		.map((call) => String(call.arguments[0]))
		.join("\n");
	assert.match(lines, /^mounting read-only: .*shared\\u\{a\} {2}approved$/m);
});

test("a sandbox is offered a rebuild once a read-only mount is approved after it was made", async (t) => {
	const { sb, run } = await sandboxFor(t, SHARED);
	const shared = await sharedDir(sb);
	t.mock.method(console, "error", () => {});
	await run();
	await approveMount(sb, shared);
	await run();
	assert.deepEqual(asked, [
		"  rebuild it now? ~10s, discards packages and masked dirs [y/N] ",
	]);
});

test("a sandbox whose read-only mounts are unchanged is not offered a rebuild", async (t) => {
	const { sb, run } = await sandboxFor(t, SHARED);
	await approveMount(sb, await sharedDir(sb));
	t.mock.method(console, "error", () => {});
	await run();
	await run();
	assert.deepEqual(asked, []);
});

test("a clone's lima.yaml is replaced whole, so a reader holding it never sees it half-written", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	assert.equal(
		await heldLimaYaml?.readFile("utf8"),
		'{"mounts": []}\n',
		"the file was rewritten where it stood",
	);
	assert.deepEqual(
		(await readdir(join(limaHome, sb.instance))).filter((f) =>
			f.endsWith(".tmp"),
		),
		[],
	);
});

test("a new sandbox whose guest lacks the history mount still starts, with a warning naming it", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	historyMounted = false;
	const said = t.mock.method(console, "error", () => {});
	const result = (await run()) as { created: boolean };
	assert.equal(result.created, true);
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.match(
		lines,
		/warning: the guest's ~\/\.claude is not ready \(projects is not mounted from the host\)/,
	);
});

test("a stopped sandbox has ~/.claude readied again on its next start, so a first boot cut short is mended", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	status = "Stopped";
	fenced = false;
	calls.length = 0;
	await run();
	assert.deepEqual(calls, [
		"start behind the gatekeeper",
		"apply masks",
		"ready ~/.claude",
	]);
});

test("a stopped sandbox whose history directory was deleted gets it back, readable by its owner only, before it boots", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	await rm(historyDirOf(sb), { recursive: true });
	status = "Stopped";
	await run();
	const mode = (await stat(historyDirOf(sb))).mode & 0o777;
	assert.equal(mode.toString(8), "700");
});

test("masks are applied before setup runs", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	assert.deepEqual(calls, [
		"start behind the gatekeeper",
		"apply masks",
		"ready ~/.claude",
		"run exec </dev/null; npm ci",
	]);
});

test("setup is skipped when the masks it would install under failed", async (t) => {
	maskExit = 1;
	const { run } = await sandboxFor(t, BOTH);
	const result = (await run()) as { setupOk: boolean };
	assert.equal(result.setupOk, false);
	assert.deepEqual(calls, [
		"start behind the gatekeeper",
		"apply masks",
		"ready ~/.claude",
	]);
});

test("a sandbox already running behind its gatekeeper is not started again", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	calls.length = 0;
	await run();
	assert.deepEqual(calls, [
		"leave the fence alone",
		"apply masks",
		"ready ~/.claude",
	]);
});

test("a sandbox already running is handed the project's policy again, so a tightened list decides its next connections", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { network: { allow: ["example.com"] } };',
	);
	await run();
	fencedWith = null;
	await run();
	const { BUILTIN_ALLOW } = await import("../network/policy.ts");
	assert.deepEqual(fencedWith, {
		allow: [...BUILTIN_ALLOW, "example.com"],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
});

test("removing a stopped sandbox deletes it without starting it", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	const { destroy } = await import("./lifecycle.ts");
	status = "Stopped";
	fenced = false;
	calls.length = 0;
	await destroy(sb);
	assert.deepEqual(calls, ["delete the VM"]);
});

test("removing a sandbox stops a masking view its killed helper left running", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	const { destroy } = await import("./lifecycle.ts");
	calls.length = 0;
	await destroy(sb);
	assert.deepEqual(calls, ["force stop", "delete the VM", "stop the view"]);
});

test("removing a sandbox keeps its Claude history on the host", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	const transcript = join(historyDirOf(sb), "-project", "session.jsonl");
	await mkdir(dirname(transcript), { recursive: true });
	await writeFile(transcript, "written by the guest");
	const { destroy } = await import("./lifecycle.ts");
	await destroy(sb);
	assert.equal(await readFile(transcript, "utf8"), "written by the guest");
});

/** A stopped sandbox from before the history mount: its lima.yaml mounts the project alone. */
async function stoppedFromBeforeTheMount(sb: Sandbox): Promise<void> {
	await mkdir(join(limaHome, sb.instance), { recursive: true });
	await writeFile(
		join(limaHome, sb.instance, "lima.yaml"),
		`{"mounts": ${JSON.stringify([{ location: sb.cwd, writable: true }])}}\n`,
		"utf8",
	);
	exists = true;
	status = "Stopped";
}

/** As if the image or the project config changed since the sandbox was made. */
async function templateChangedSinceCreation(sb: Sandbox): Promise<void> {
	const dir = join(process.env.XDG_DATA_HOME ?? "", "playpen", "templates");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, `${sb.sandbox}.yaml`), "{}\n", "utf8");
}

test("the remove prompt says where on the host a sandbox's Claude history stays", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	const { historyNotice } = await import("./lifecycle.ts");
	assert.deepEqual(await historyNotice(sb), [
		`Claude transcripts and memory stay on the host, in ${historyDirOf(sb)}.`,
	]);
});

test("the remove prompt says a sandbox from before the history mount has its history on its disk, and how to copy it out", async (t) => {
	const { sb } = await sandboxFor(t, BOTH);
	await stoppedFromBeforeTheMount(sb);
	const { historyNotice } = await import("./lifecycle.ts");
	const notice = (await historyNotice(sb)).join("\n");
	assert.match(notice, /on the VM's disk, from before the history mount/);
	assert.match(
		notice,
		/playpen run -- sh -c 'tar -C ~ -cf claude-projects\.tar \.claude\/projects'/,
	);
	assert.deepEqual(calls, [], "the VM was touched to find out");
});

test("a rebuild offered to a sandbox from before the history mount says its history goes with it", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await stoppedFromBeforeTheMount(sb);
	await templateChangedSinceCreation(sb);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.match(lines, /on the VM's disk, from before the history mount/);
	assert.equal(asked.length, 1, "no rebuild was offered");
});

test("a rebuild offered to a sandbox with the history mount says nothing about history", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	status = "Stopped";
	await templateChangedSinceCreation(sb);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.doesNotMatch(lines, /Claude transcripts/);
	assert.equal(asked.length, 1, "no rebuild was offered");
});

test("a running sandbox whose masking view is gone is force stopped first, then started fresh", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	fenceState = "sealed-no-gatekeeper";
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(calls.slice(0, 2), [
		"force stop",
		"start behind the gatekeeper",
	]);
});

test("a running sandbox whose masking view is gone says why it restarts", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			`the masking view ${sb.instance} was started with is gone; stopping it to start it fresh`,
		),
		lines.join("\n"),
	);
});

/** The helper was killed, then its view either kept serving, or failed and left a dead mount. */
function helperKilledLeaving(view: NonNullable<typeof leftView>): void {
	helperRunning = false;
	leftView = view;
	deadMount = view !== "answers";
	calls.length = 0;
}

/**
 * Runs `step` with every view probe's timeout run out as soon as one waits on
 * it, however much file I/O comes first.
 */
async function withProbeTimedOut<T>(
	t: TestContext,
	step: () => Promise<T>,
): Promise<T> {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let settled = false;
	const result = step().finally(() => {
		settled = true;
	});
	result.catch(() => {});
	while (!settled) {
		await setImmediate();
		t.mock.timers.tick(VIEW_PROBE_TIMEOUT_MS);
	}
	return result;
}

test("a start whose masking view exited while no helper ran unmounts it before asking Lima, then force stops the VM and boots it fresh", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("exited");
	qemuUp = true;
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(calls.slice(0, 3), [
		"unmount the view",
		"force stop",
		"start behind the gatekeeper",
	]);
});

test("a start whose masking view exited while no helper ran says why it stops the VM, as the helper would", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("exited");
	qemuUp = true;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes("playpen is stopping the VM: the masking view exited"),
		lines.join("\n"),
	);
});

test("a start whose masking view hung while no helper ran aborts and kills it before unmounting it and force stopping the VM", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("hung");
	qemuUp = true;
	const said = t.mock.method(console, "error", () => {});
	await withProbeTimedOut(t, run);
	assert.deepEqual(calls.slice(0, 3), [
		"abort and kill the view",
		"unmount the view",
		"force stop",
	]);
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"playpen is stopping the VM: the masking view stopped responding",
		),
		lines.join("\n"),
	);
});

test("a start whose masking view exited after its VM stopped unmounts it and stops nothing", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("exited");
	qemuUp = false;
	status = "Stopped";
	t.mock.method(console, "error", () => {});
	await run();
	assert.equal(calls[0], "unmount the view");
	assert.ok(!calls.includes("force stop"), calls.join(", "));
});

test("a start whose masking view exited after its VM stopped says nothing of stopping the VM", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("exited");
	qemuUp = false;
	status = "Stopped";
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		!lines.some((line) => line.startsWith("playpen is stopping the VM")),
		lines.join("\n"),
	);
});

test("a start whose masking view still runs but lost its connection, while no helper ran, kills it as hung before force stopping the VM", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("disconnected");
	qemuUp = true;
	const said = t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(calls.slice(0, 3), [
		"abort and kill the view",
		"unmount the view",
		"force stop",
	]);
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"playpen is stopping the VM: the masking view stopped responding",
		),
		lines.join("\n"),
	);
});

test("a start whose masking view dies while it is probed, while no helper ran, takes it as exited", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("dies while probed");
	qemuUp = true;
	const said = t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(calls.slice(0, 2), ["unmount the view", "force stop"]);
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes("playpen is stopping the VM: the masking view exited"),
		lines.join("\n"),
	);
});

test("stopping a sandbox whose masking view exited while no helper ran unmounts it before asking Lima, then force stops its qemu", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("exited");
	qemuUp = true;
	t.mock.method(console, "error", () => {});
	const { stop } = await import("./lifecycle.ts");
	await stop(sb);
	assert.deepEqual(calls, ["unmount the view", "force stop"]);
});

test("removing a sandbox whose masking view exited while no helper ran force stops its qemu before deleting it", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("exited");
	qemuUp = true;
	t.mock.method(console, "error", () => {});
	const { destroy } = await import("./lifecycle.ts");
	await destroy(sb);
	assert.deepEqual(calls, ["unmount the view", "force stop", "delete the VM"]);
});

/** Another sandbox, known to the store, whose view hung after its helper was killed. */
async function anotherSandboxHangs(): Promise<void> {
	const { save } = await import("./store.ts");
	await save({
		name: OTHER,
		cwd: "/home/me/other",
		created: "2026-09-16T00:00:00.000Z",
		lastUsed: "2026-09-16T00:00:00.000Z",
		imageHash: "h",
	});
	otherViewHung = true;
	calls.length = 0;
}

const OTHER_HANGS =
	"the masking view of other-0123abcd stopped responding with no helper to stop it, and Lima waits on it for every sandbox\n" +
	"  stop it first: cd /home/me/other && playpen stop";

test("a start refuses while another sandbox's view hangs with no helper, naming it, rather than wait on Lima for good", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	await anotherSandboxHangs();
	await assert.rejects(withProbeTimedOut(t, run), { message: OTHER_HANGS });
	assert.deepEqual(calls, []);
});

test("a stop refuses while another sandbox's view hangs with no helper, naming it, rather than wait on Lima for good", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	await anotherSandboxHangs();
	const { stop } = await import("./lifecycle.ts");
	await assert.rejects(
		withProbeTimedOut(t, () => stop(sb)),
		{ message: OTHER_HANGS },
	);
	assert.deepEqual(calls, []);
});

/** A record cut off mid-object, as no playpen writes one: written by another. */
async function anotherPlaypenWrote(path: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, '{"pid": ');
}

function viewRecordOf(sb: Sandbox): string {
	return join(shareDirOf(sb), "view.json");
}

function refusal(path: string): string {
	return (
		`${path}: Unexpected end of JSON input\n` +
		"  this sandbox was started by a different playpen; run `playpen stop && playpen start`"
	);
}

test("a start refuses a sandbox whose helper.json another playpen wrote, naming it, rather than start a second helper", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await anotherPlaypenWrote(helperRecordOf(sb.sandbox));
	await assert.rejects(run(), {
		message: refusal(helperRecordOf(sb.sandbox)),
	});
	assert.deepEqual(calls, []);
});

test("a start refuses a sandbox whose view.json another playpen wrote, naming it, rather than stop its VM as one whose view is gone", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await anotherPlaypenWrote(viewRecordOf(sb));
	await assert.rejects(run(), { message: refusal(viewRecordOf(sb)) });
	assert.deepEqual(calls, []);
});

test("stopping a sandbox whose helper.json another playpen wrote stops it through Lima, then clears its fence", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await anotherPlaypenWrote(helperRecordOf(sb.sandbox));
	t.mock.method(console, "error", () => {});
	const { stop } = await import("./lifecycle.ts");
	await stop(sb);
	assert.deepEqual(calls, ["stop", "clear the fence"]);
});

test("removing a sandbox whose helper.json another playpen wrote deletes it, then clears its fence", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await anotherPlaypenWrote(helperRecordOf(sb.sandbox));
	t.mock.method(console, "error", () => {});
	const { destroy } = await import("./lifecycle.ts");
	await destroy(sb);
	assert.deepEqual(calls, ["force stop", "delete the VM", "clear the fence"]);
});

test("stopping a sandbox whose helper.json another playpen wrote takes down the view it finds hung before asking Lima, then force stops its qemu", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await anotherPlaypenWrote(helperRecordOf(sb.sandbox));
	foundView = "hung";
	qemuUp = true;
	t.mock.method(console, "error", () => {});
	const { stop } = await import("./lifecycle.ts");
	await withProbeTimedOut(t, () => stop(sb));
	assert.deepEqual(calls, [
		"abort and kill the found view",
		"stop the found view",
		"force stop",
		"clear the fence",
	]);
});

test("stopping a sandbox whose view.json another playpen wrote stops the view it finds once the VM is gone", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await anotherPlaypenWrote(viewRecordOf(sb));
	foundView = "answers";
	t.mock.method(console, "error", () => {});
	const { stop } = await import("./lifecycle.ts");
	await stop(sb);
	assert.deepEqual(calls, ["stop", "clear the fence", "stop the found view"]);
});

test("stopping a sandbox whose view.json another playpen wrote clears it, so the next start begins clean", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	await anotherPlaypenWrote(viewRecordOf(sb));
	t.mock.method(console, "error", () => {});
	const { stop } = await import("./lifecycle.ts");
	await stop(sb);
	await run();
	assert.ok(calls.includes("start behind the gatekeeper"), calls.join(", "));
});

test("removing a sandbox whose view.json another playpen wrote deletes it, then stops the view it finds", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await anotherPlaypenWrote(viewRecordOf(sb));
	foundView = "answers";
	t.mock.method(console, "error", () => {});
	const { destroy } = await import("./lifecycle.ts");
	await destroy(sb);
	assert.deepEqual(calls, [
		"force stop",
		"delete the VM",
		"clear the fence",
		"stop the found view",
	]);
});

test("a start refuses while another sandbox, whose helper.json another playpen wrote, has a view found hung, naming it", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	await anotherSandboxHangs();
	await anotherPlaypenWrote(helperRecordOf(OTHER));
	await assert.rejects(withProbeTimedOut(t, run), { message: OTHER_HANGS });
});

test("a start leaves alone a masking view that still answers, though no helper runs", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("answers");
	viewMasks = ["node_modules"];
	qemuUp = true;
	t.mock.method(console, "error", () => {});
	await run();
	assert.ok(!calls.includes("unmount the view"), calls.join(", "));
	assert.ok(!calls.includes("force stop"), calls.join(", "));
});

test("a start leaves a failed masking view to the helper that watches it", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	helperKilledLeaving("exited");
	// The helper is back and unmounts it on its next pass; Lima can read the VM meanwhile.
	helperRunning = true;
	deadMount = false;
	qemuUp = true;
	t.mock.method(console, "error", () => {});
	await run();
	assert.ok(!calls.includes("unmount the view"), calls.join(", "));
});

test("a start says why the helper stopped the VM, once", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await run();
	await mkdir(shareDirOf(sb), { recursive: true });
	await writeFile(
		join(shareDirOf(sb), "stopped"),
		"playpen is stopping the VM: the masking view exited\n",
	);
	const said = t.mock.method(console, "error", () => {});
	await run();
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.deepEqual(
		lines.filter((line) => line.startsWith("playpen is stopping")),
		["playpen is stopping the VM: the masking view exited"],
	);
});

test("a sandbox running with no gatekeeper gets one back", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	calls.length = 0;
	fenceState = "sealed-no-gatekeeper";
	await run();
	assert.deepEqual(calls, [
		"start behind the gatekeeper",
		"apply masks",
		"ready ~/.claude",
	]);
});

test("a sandbox whose guest cannot reach the gatekeeper is started, with a warning", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	helperEgress = false;
	const warnings = t.mock.method(console, "error", () => {});
	await run();
	const said = warnings.mock.calls
		.map((c) => String(c.arguments[0]))
		.join("\n");
	assert.match(said, /has no network/);
	assert.match(said, /systemctl status playpen-tun2proxy/);
	assert.ok(
		calls.includes("start behind the gatekeeper"),
		`expected the sandbox to be started anyway, got ${calls.join(", ")}`,
	);
});

test("a sandbox already running without egress warns again instead of restarting it", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	calls.length = 0;
	helperEgress = false;
	fenceState = "sealed-no-egress";
	const warnings = t.mock.method(console, "error", () => {});
	await run();
	const said = warnings.mock.calls
		.map((c) => String(c.arguments[0]))
		.join("\n");
	assert.match(said, /has no network/);
	assert.deepEqual(calls, [
		"leave the fence alone",
		"apply masks",
		"ready ~/.claude",
	]);
});

test("a sandbox running outside its fence is refused, not attached to", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	fenceState = "unsealed";
	await assert.rejects(run(), /outside its network fence/);
});

test("the hosts a project names are allowed on top of the ones playpen ships", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { network: { allow: ["example.com"], mode: "log" } };',
	);
	await run();
	const { BUILTIN_ALLOW } = await import("../network/policy.ts");
	assert.deepEqual(fencedWith, {
		allow: [...BUILTIN_ALLOW, "example.com"],
		mode: "log",
		ports: [],
		secrets: [],
	});
});

test("a port entry brings its own localhost entry into the policy, and reaches the helper as a port", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { network: { allow: ["example.com"], ports: [1234, { host: 5000, guest: 4321 }] } };',
	);
	await run();
	const { BUILTIN_ALLOW } = await import("../network/policy.ts");
	assert.deepEqual(fencedWith, {
		allow: [
			...BUILTIN_ALLOW,
			"example.com",
			"localhost:1234",
			"localhost:5000",
		],
		mode: "enforce",
		ports: [
			{ host: 1234, guest: 1234 },
			{ host: 5000, guest: 4321 },
		],
		secrets: [],
	});
});

test("a secret's hosts are allowed without being listed, and the secret reaches the helper's policy", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { network: { allow: ["example.com"], secrets: [{ env: "GH_TOKEN", hosts: ["api.github.com", "github.com"] }, { env: "NPM_TOKEN", hosts: ["registry.example.com"] }] } };',
	);
	await run();
	const { BUILTIN_ALLOW } = await import("../network/policy.ts");
	assert.deepEqual(fencedWith, {
		allow: [
			...BUILTIN_ALLOW,
			"example.com",
			"api.github.com",
			"github.com",
			"registry.example.com",
		],
		mode: "enforce",
		ports: [],
		secrets: [
			{ env: "GH_TOKEN", hosts: ["api.github.com", "github.com"] },
			{ env: "NPM_TOKEN", hosts: ["registry.example.com"] },
		],
	});
});

test("each secret is reported by name and hosts, and its value stays out of the output, so a later injector cannot print it", async (t) => {
	process.env.PLAYPEN_TEST_TOKEN = "ghp_not-to-be-printed";
	t.after(() => {
		delete process.env.PLAYPEN_TEST_TOKEN;
	});
	const { run } = await sandboxFor(
		t,
		'export default { network: { secrets: [{ env: "PLAYPEN_TEST_TOKEN", hosts: ["api.github.com", "github.com"] }] } };',
	);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"naming PLAYPEN_TEST_TOKEN for api.github.com, github.com (not injected yet)",
		),
		`expected a naming line, got:\n${lines.join("\n")}`,
	);
	assert.equal(
		lines.some((line) => line.includes("ghp_not-to-be-printed")),
		false,
		"the value appeared in the output",
	);
});

test("a bad secret fails the config load, so the sandbox starts with no project policy", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { network: { allow: ["example.com"], secrets: [{ env: "gh_token", hosts: ["github.com"] }] } };',
	);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0])).join("\n");
	assert.match(
		lines,
		/`network\.secrets\[0\]\.env` must be an environment variable name/,
	);
	assert.deepEqual(fencedWith?.secrets, []);
	assert.equal(fencedWith?.allow.includes("example.com"), false);
});

test("a config that cannot be loaded is reported with the invisible characters in its import paths escaped", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await writeFile(
		join(sb.cwd, "playpen.config.js"),
		'import "../\u202eevil.js"; export default {};',
		"utf8",
	);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls
		.map((call) => String(call.arguments[0]))
		.join("\n");
	assert.match(
		lines,
		/not loaded \(.*"\.\.\/\\u\{202e\}evil\.js", which is outside/,
	);
});

test("a guest port nothing could listen on is named in a warning, and the sandbox still starts", async (t) => {
	const { run } = await sandboxFor(
		t,
		"export default { network: { ports: [{ host: 5000, guest: 4321 }] } };",
	);
	helperUnbound = [{ host: 5000, guest: 4321 }];
	const warnings = t.mock.method(console, "error", () => {});
	await run();
	const said = warnings.mock.calls
		.map((c) => String(c.arguments[0]))
		.join("\n");
	assert.match(
		said,
		/warning: host port 5000 is not at the guest's localhost:4321/,
	);
	assert.ok(
		calls.includes("start behind the gatekeeper"),
		`expected the sandbox to be started anyway, got ${calls.join(", ")}`,
	);
});

test("a session whose VM the helper stopped says why when its shell returns", async (t) => {
	const { sb } = await sandboxFor(t, NO_MASKS);
	const { attached } = await import("./lifecycle.ts");
	const said = t.mock.method(console, "error", () => {});
	await attached(sb as never, false, async () => {
		await mkdir(shareDirOf(sb), { recursive: true });
		await writeFile(
			join(shareDirOf(sb), "stopped"),
			"playpen is stopping the VM: the masking view stopped responding\n",
		);
	});
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"playpen is stopping the VM: the masking view stopped responding",
		),
		lines.join("\n"),
	);
});

test("the last session to detach leaves the stop to the helper when the helper is stopping the VM", async (t) => {
	const { sb } = await sandboxFor(t, NO_MASKS);
	const { attached } = await import("./lifecycle.ts");
	t.mock.method(console, "error", () => {});
	await attached(sb as never, true, async () => {
		await mkdir(shareDirOf(sb), { recursive: true });
		await writeFile(
			join(shareDirOf(sb), "stopped"),
			"playpen is stopping the VM: the masking view exited\n",
		);
	});
	assert.deepEqual(
		calls.filter((c) => c.endsWith("stop")),
		[],
	);
});

test("the last session to detach stops the sandbox", async (t) => {
	const { sb } = await sandboxFor(t, BOTH);
	const { attached } = await import("./lifecycle.ts");
	await attached(sb as never, true, async () => {});
	assert.ok(calls.includes("stop"), `expected a stop in ${calls.join(", ")}`);
});

test("detaching leaves the sandbox running while another session is attached", async (t) => {
	const { sb } = await sandboxFor(t, BOTH);
	const { attached } = await import("./lifecycle.ts");
	await attached(sb as never, true, () => anotherSessionAttaches(sb.sandbox));
	assert.deepEqual(
		calls.filter((c) => c === "stop"),
		[],
	);
});

test("a session that asked to keep the sandbox does not stop it", async (t) => {
	const { sb } = await sandboxFor(t, BOTH);
	const { attached } = await import("./lifecycle.ts");
	await attached(sb as never, false, async () => {});
	assert.deepEqual(
		calls.filter((c) => c === "stop"),
		[],
	);
});
