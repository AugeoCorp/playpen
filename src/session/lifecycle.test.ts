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
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, type TestContext, test } from "node:test";
import { loadBaseImage } from "../image/base.ts";
import {
	type ImageOptions,
	imageHash,
	type ProjectMount,
} from "../image/render.ts";
import { rewriteConfig } from "../lima/client.ts";
import type { HeldSecret } from "../network/fence.ts";
import type { Policy, PortForward } from "../network/policy.ts";
import { FUSEVIEW_VERSION } from "../share/build.ts";
import { withTerminal } from "../testing/terminal.ts";
import { baseInstanceName } from "./identity.ts";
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
/** The secrets `bringUp` was last handed, values included. */
let fencedHeld: readonly HeldSecret[] = [];
/** The first `TEST_TOKEN` a `limactl` call could have inherited. */
let limactlSaw: string | undefined;
/** Whether a helper is running: false until `bringUp` spawns one, and again when a test kills it. */
let helperLive = false;
/** What each write of the guest's placeholder profile was given on stdin. */
const profileWrites: (string | undefined)[] = [];
let profileExit = 0;
/** The guest's login profile as it stood when setup ran. */
let profileAtSetup: string | undefined;
/** When start built the view, if it did. */
let viewBuilt: "before the fence" | "after the fence" | undefined;
/** The masks of the view the fake says is running, if one is. */
let viewMasks: string[] | undefined;
/** The fuseview version that view's record holds. */
let viewVersion = FUSEVIEW_VERSION;
/** Why the fake cannot prepare a view, if it cannot: no Go, or macOS. */
let viewUnpreparable: string | undefined;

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

mock.module("../share/platform.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		async prepareView() {
			if (viewUnpreparable !== undefined) throw new Error(viewUnpreparable);
			viewBuilt = fenced ? "after the fence" : "before the fence";
		},
		liveView: async () =>
			viewMasks === undefined
				? undefined
				: {
						path: "/data/share/mount",
						masked: viewMasks,
						version: viewVersion,
						stop: async () => {
							calls.push("stop the view");
						},
					},
		unmountView: async () => {
			calls.push("unmount the view");
		},
	},
});

mock.module("../network/fence.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		fenceStatus: async () => (exists ? fenceState : "stopped"),
		liveHelper: async () =>
			helperLive
				? {
						pid: 1,
						start: "1",
						boot: "b",
						gatekeeperPort: 1080,
						ready: true,
						egress: helperEgress,
						unboundPorts: helperUnbound,
						policy: "1:2",
						secrets: [],
					}
				: null,
		// Like the real one: the policy is written whatever state the fence is
		// in, and a sandbox that is already up behind a gatekeeper is left where
		// it is rather than started a second time.
		async bringUp(opts: { policy: Policy; held: readonly HeldSecret[] }) {
			fencedWith = opts.policy;
			fencedHeld = opts.held;
			const up = fenceState === "sealed" || fenceState === "sealed-no-egress";
			if (fenced && up) {
				calls.push("leave the fence alone");
				return;
			}
			fenced = true;
			helperLive = true;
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
		list: async () => [
			{
				name: baseInstanceName(imageHash(await loadBaseImage()), "2026-09-16"),
			},
		],
		// The real one: it edits the file these tests read back.
		rewriteConfig,
		async get(name: string) {
			limactlSaw ??= process.env.TEST_TOKEN;
			return exists ? { name, status, memory: instanceMemory } : null;
		},
		readConfig: async (name: string) =>
			readFile(join(limaHome, name, "lima.yaml"), "utf8").catch(
				() => undefined,
			),
		stop: async (_name: string, force = false) => {
			calls.push(force ? "force stop" : "stop");
			status = "Stopped";
			fenced = false;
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
			await heldLimaYaml?.close();
			heldLimaYaml = await open(path, "r");
		},
		async runScript(
			_instance: string,
			script: string,
			opts?: { input?: string },
		) {
			if (script.includes("profile.d")) {
				profileWrites.push(opts?.input);
				return { code: profileExit, stdout: "", stderr: "read-only" };
			}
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
			profileAtSetup = profileWrites.at(-1);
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
	config: string | undefined,
	directory = "project",
): Promise<{ sb: Sandbox; run: () => Promise<unknown> }> {
	const root = await mkdtemp(join(tmpdir(), "playpen-lifecycle-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const project = join(root, directory);
	await mkdir(project, { recursive: true });
	if (config !== undefined)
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
	fencedHeld = [];
	limactlSaw = undefined;
	helperLive = false;
	profileWrites.length = 0;
	profileExit = 0;
	profileAtSetup = undefined;
	status = "Running";
	asked.length = 0;
	answer = false;
	viewMasks = undefined;
	viewVersion = FUSEVIEW_VERSION;
	viewBuilt = undefined;
	viewUnpreparable = undefined;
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
	if (config !== undefined)
		await pinConfig(
			sb.sandbox,
			await readConfigGraph(project, "playpen.config.js"),
		);
	return { sb, run: () => ensureRunning(sb) };
}

/** Sets each variable for this test only. */
function setEnv(t: TestContext, values: Record<string, string>): void {
	Object.assign(process.env, values);
	t.after(() => {
		Object.keys(values).forEach((name) => {
			delete process.env[name];
		});
	});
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
	const made = render(await loadBaseImage(), { ...defaults, ...image, mount });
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
	await madeWith(sb, { location: sb.cwd }, { disk: "30GiB" });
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
			"  each entry must be one path inside the project, relative to it: no leading /, no . or .. segments, no doubled /, no globs, no leading or trailing spaces",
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

test("a start that attaches to a sandbox running another masking view warns, and builds nothing", async (t) => {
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
				"warning: this sandbox runs another version of the masking view; `playpen stop && playpen start` to pick up this one",
			],
			undefined,
		],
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

test("a stopped masked sandbox builds its view before its network helper starts, so no helper is left building", async (t) => {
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

test("a sandbox with no masks builds no view", async (t) => {
	const { run } = await sandboxFor(t, NO_MASKS);
	await run();
	assert.equal(viewBuilt, undefined);
});

const MASKED_SIXTEEN =
	'export default { memory: 16, masked: ["node_modules"] };';

test("a new masked sandbox with a memory asks for its view", async (t) => {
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

test("a project inside Lima's home is refused before its config is offered for approval", async (t) => {
	const { sb, run } = await sandboxFor(t, undefined, "lima/project");
	await writeFile(join(sb.cwd, "playpen.config.js"), BOTH, "utf8");
	withTerminal(t, true);
	answer = true;
	await assert.rejects(run(), /refusing to mount .*: it is inside .*lima/);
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
	assert.deepEqual(calls, ["unmount the view", "delete the VM"]);
});

test("removing a sandbox stops a masking view its killed helper left running", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	viewMasks = ["node_modules"];
	const { destroy } = await import("./lifecycle.ts");
	calls.length = 0;
	await destroy(sb);
	assert.deepEqual(calls, [
		"unmount the view",
		"force stop",
		"delete the VM",
		"stop the view",
	]);
});

test("removing a sandbox forgets why its helper stopped the VM, so a new sandbox for the project does not say it", async (t) => {
	const { sb, run } = await sandboxFor(t, NO_MASKS);
	await run();
	await mkdir(shareDirOf(sb), { recursive: true });
	await writeFile(
		join(shareDirOf(sb), "stopped"),
		"playpen is stopping the VM: the masking view exited\n",
	);
	const { destroy } = await import("./lifecycle.ts");
	await destroy(sb);
	exists = false;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.deepEqual(
		lines.filter((line) => line.startsWith("playpen is stopping")),
		[],
	);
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
	setEnv(t, { GH_TOKEN: "ghp_a", NPM_TOKEN: "npm_a" });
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

test("each secret is reported by name and hosts, and its value stays out of the output", async (t) => {
	setEnv(t, { TEST_TOKEN: "ghp_not-to-be-printed" });
	const { run } = await sandboxFor(
		t,
		'export default { network: { secrets: [{ env: "TEST_TOKEN", hosts: ["api.github.com", "github.com"] }] } };',
	);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((c) => String(c.arguments[0]));
	assert.ok(
		lines.includes(
			"secret TEST_TOKEN for api.github.com, github.com: the guest holds a placeholder, swapped for the value in the Authorization header of HTTPS requests to them",
		),
		`expected a naming line, got:\n${lines.join("\n")}`,
	);
	assert.equal(
		lines.some((line) => line.includes("ghp_not-to-be-printed")),
		false,
		"the value appeared in the output",
	);
});

test("a config that fails to load refuses the start, saying why, before anything is built", async (t) => {
	const { run } = await sandboxFor(
		t,
		'export default { network: { secrets: [{ env: "gh_token", hosts: ["github.com"] }] } };',
	);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), {
		message:
			/^refused: playpen\.config\.js not loaded \(playpen\.config\.js: `network\.secrets\[0\]\.env` must be an environment variable name/,
	});
	assert.equal(exists, false);
	assert.deepEqual(calls, []);
});

test("a changed config with no terminal to approve it on refuses the start, before anything is built", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await writeFile(join(sb.cwd, "playpen.config.js"), `${BOTH}\n`, "utf8");
	withTerminal(t, false);
	await assert.rejects(run(), {
		message:
			/^refused: playpen\.config\.js has changed since you approved it, and approval needs a terminal/,
	});
	assert.equal(exists, false);
	assert.deepEqual(calls, []);
});

test("a running sandbox whose config changed, with no terminal, is refused and left running", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	calls.length = 0;
	await writeFile(join(sb.cwd, "playpen.config.js"), `${BOTH}\n`, "utf8");
	withTerminal(t, false);
	await assert.rejects(run(), {
		message:
			/^refused: playpen\.config\.js has changed since you approved it, and approval needs a terminal/,
	});
	assert.equal(status, "Running");
	assert.deepEqual(calls, []);
});

test("a stopped sandbox sharing its masking view, whose config changed with no terminal, keeps its share and is not started", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await stoppedSharing(sb, viewShareOf(sb));
	await writeFile(join(sb.cwd, "playpen.config.js"), `${BOTH}\n`, "utf8");
	withTerminal(t, false);
	const before = await limaYamlOf(sb);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), { message: /^refused: / });
	assert.equal(await limaYamlOf(sb), before);
	assert.deepEqual(calls, []);
});

test("a changed config whose approval is declined refuses the start, before anything is built", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await writeFile(join(sb.cwd, "playpen.config.js"), `${BOTH}\n`, "utf8");
	withTerminal(t, true);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), {
		message:
			/^refused: approving playpen\.config\.js was declined; run playpen start again and approve it$/,
	});
	assert.equal(exists, false);
	assert.deepEqual(calls, []);
});

test("an approved config that is gone, with no terminal, refuses the start, before anything is built", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await rm(join(sb.cwd, "playpen.config.js"));
	withTerminal(t, false);
	await assert.rejects(run(), {
		message:
			/^refused: the approved playpen\.config\.js is gone, and approval needs a terminal/,
	});
	assert.equal(exists, false);
	assert.deepEqual(calls, []);
});

test("an approved config that is gone, declined, refuses the start, before anything is built", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await rm(join(sb.cwd, "playpen.config.js"));
	withTerminal(t, true);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), {
		message:
			/^refused: the approved playpen\.config\.js is gone and continuing without it was declined/,
	});
	assert.equal(exists, false);
	assert.deepEqual(calls, []);
});

test("an approved config that is gone, approved at a terminal, starts the sandbox", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await rm(join(sb.cwd, "playpen.config.js"));
	withTerminal(t, true);
	answer = true;
	t.mock.method(console, "error", () => {});
	await run();
	assert.deepEqual(calls, ["start behind the gatekeeper", "ready ~/.claude"]);
});

/** Whether `path` is still approved, asked with no terminal so nothing new is. */
async function stillApproved(
	t: TestContext,
	sb: Sandbox,
	path: string,
): Promise<boolean> {
	const { approveMounts } = await import("./trust.ts");
	withTerminal(t, false);
	return (await approveMounts(sb.sandbox, [path])).includes(path);
}

test("approving the removal of an approved config forgets the mounts it named", async (t) => {
	const { sb, run } = await sandboxFor(t, SHARED);
	const shared = await sharedDir(sb);
	await approveMount(sb, shared);
	await rm(join(sb.cwd, "playpen.config.js"));
	withTerminal(t, true);
	answer = true;
	t.mock.method(console, "error", () => {});
	await run();
	assert.equal(await stillApproved(t, sb, shared), false);
});

test("a refused start keeps the mounts approved before it", async (t) => {
	const { sb, run } = await sandboxFor(t, SHARED);
	const shared = await sharedDir(sb);
	await approveMount(sb, shared);
	await writeFile(join(sb.cwd, "playpen.config.js"), `${SHARED}\n`, "utf8");
	withTerminal(t, false);
	t.mock.method(console, "error", () => {});
	await assert.rejects(run(), { message: /^refused: / });
	assert.equal(await stillApproved(t, sb, shared), true);
});

test("a load error's control characters reach the refusal escaped", async (t) => {
	const { run } = await sandboxFor(t, 'throw new Error("\\u001b[2J");');
	await assert.rejects(run(), {
		message: /^refused: playpen\.config\.js not loaded \(\\u\{1b\}\[2J\)$/,
	});
});

test("a project that never had a config starts", async (t) => {
	const { run } = await sandboxFor(t, undefined);
	await run();
	assert.deepEqual(calls, ["start behind the gatekeeper", "ready ~/.claude"]);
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

test("stopping a sandbox first unmounts its view, since a dead view's mount keeps Lima from seeing the VM to stop it", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await run();
	const { stop } = await import("./lifecycle.ts");
	calls.length = 0;
	await stop(sb);
	assert.deepEqual(calls, ["unmount the view", "stop"]);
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

const TOKEN = "ghp_correct-horse-battery-staple";
const ONE_SECRET =
	'export default { network: { secrets: [{ env: "TEST_TOKEN", hosts: ["api.github.com"] }] } };';

test("the helper is handed each secret's name and value", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { run } = await sandboxFor(t, ONE_SECRET);
	await run();
	assert.deepEqual(fencedHeld, [{ env: "TEST_TOKEN", value: TOKEN }]);
});

test("the helper is handed a value the project's .env sets", async (t) => {
	const { sb, run } = await sandboxFor(t, ONE_SECRET);
	await writeFile(join(sb.cwd, ".env"), `TEST_TOKEN=${TOKEN}\n`);
	await run();
	assert.deepEqual(fencedHeld, [{ env: "TEST_TOKEN", value: TOKEN }]);
});

test("a project with no secrets starts though its .env is a link", async (t) => {
	const { sb, run } = await sandboxFor(t, BOTH);
	await symlink("/nowhere", join(sb.cwd, ".env"));
	await assert.doesNotReject(run());
});

const EXPOSED =
	"warning: TEST_TOKEN is taken from .env, which the sandbox can read or override; mask both .env and .env.local to prevent that";

test("a secret taken from a .env that is not masked is a warning", async (t) => {
	const { sb, run } = await sandboxFor(t, ONE_SECRET);
	await writeFile(join(sb.cwd, ".env"), `TEST_TOKEN=${TOKEN}\n`);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.ok(lines.includes(EXPOSED), lines.join("\n"));
});

test("a secret taken from a masked .env is a warning while .env.local is not masked, since the guest could write one over it", async (t) => {
	const { sb, run } = await sandboxFor(
		t,
		'export default { masked: [".env"], network: { secrets: [{ env: "TEST_TOKEN", hosts: ["api.github.com"] }] } };',
	);
	await writeFile(join(sb.cwd, ".env"), `TEST_TOKEN=${TOKEN}\n`);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.ok(lines.includes(EXPOSED), lines.join("\n"));
});

test("a secret taken from .env is no warning when both env files are masked", async (t) => {
	const { sb, run } = await sandboxFor(
		t,
		'export default { masked: [".env", ".env.local"], network: { secrets: [{ env: "TEST_TOKEN", hosts: ["api.github.com"] }] } };',
	);
	await writeFile(join(sb.cwd, ".env"), `TEST_TOKEN=${TOKEN}\n`);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.equal(lines.includes(EXPOSED), false, lines.join("\n"));
});

test("a secret taken from the environment is no warning, though an unmasked .env sets it too", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { sb, run } = await sandboxFor(t, ONE_SECRET);
	await writeFile(join(sb.cwd, ".env"), `TEST_TOKEN=${TOKEN}\n`);
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.equal(lines.includes(EXPOSED), false, lines.join("\n"));
});

test("limactl never sees a secret's value", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { run } = await sandboxFor(t, ONE_SECRET);
	await run();
	assert.equal(limactlSaw, undefined);
});

test("a start with secrets whose variables are unset is refused, naming every one, and nothing is booted", async (t) => {
	delete process.env.TEST_A;
	setEnv(t, { TEST_B: "", TEST_C: TOKEN });
	const { run } = await sandboxFor(
		t,
		'export default { network: { secrets: [{ env: "TEST_A", hosts: ["a.example.com"] }, { env: "TEST_B", hosts: ["b.example.com"] }, { env: "TEST_C", hosts: ["c.example.com"] }] } };',
	);
	await assert.rejects(run(), {
		message:
			"network.secrets needs TEST_A, TEST_B set in your environment, .env.local or .env",
	});
	assert.deepEqual(calls, []);
	assert.equal(fencedWith, null);
});

test("a running sandbox needs the variable again, and is left as it was without it", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { run } = await sandboxFor(t, ONE_SECRET);
	await run();
	calls.length = 0;
	delete process.env.TEST_TOKEN;
	await assert.rejects(run(), /network\.secrets needs TEST_TOKEN/);
	assert.deepEqual(calls, []);
});

const OLDER_IMAGE =
	"warning: this sandbox was made from an older image, so requests to the hosts in `network.secrets` may fail with a certificate error until it is rebuilt";

test("a sandbox with secrets kept on an older image warns that their hosts may fail its certificate checks", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { sb, run } = await sandboxFor(t, ONE_SECRET);
	await stoppedSharing(sb, { location: sb.cwd });
	await madeWith(sb, { location: sb.cwd }, { disk: "30GiB" });
	answer = false;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.ok(lines.includes(OLDER_IMAGE), lines.join("\n"));
});

test("a sandbox with secrets on the current image gives no older-image warning", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { sb, run } = await sandboxFor(t, ONE_SECRET);
	await stoppedSharing(sb, { location: sb.cwd });
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.equal(lines.includes(OLDER_IMAGE), false, lines.join("\n"));
});

test("a sandbox without secrets kept on an older image gives no older-image warning", async (t) => {
	const { sb, run } = await sandboxFor(t, undefined);
	await stoppedSharing(sb, { location: sb.cwd });
	await madeWith(sb, { location: sb.cwd }, { disk: "30GiB" });
	answer = false;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.equal(lines.includes(OLDER_IMAGE), false, lines.join("\n"));
});

const PROFILE = "export TEST_TOKEN=playpen-secret-test-token\n";

test("the guest gets each secret's placeholder in its login profile, and never the value", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { run } = await sandboxFor(t, ONE_SECRET);
	await run();
	assert.deepEqual(profileWrites, [PROFILE]);
});

test("a sandbox that is already up has its placeholders written again", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { run } = await sandboxFor(t, ONE_SECRET);
	await run();
	// A second command is a second process, with the variable set again.
	setEnv(t, { TEST_TOKEN: TOKEN });
	await run();
	assert.deepEqual(profileWrites, [PROFILE, PROFILE]);
});

test("setup runs with the placeholders already in the guest's login profile, since its login shell reads them", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { run } = await sandboxFor(
		t,
		'export default { setup: ["npm ci"], network: { secrets: [{ env: "TEST_TOKEN", hosts: ["api.github.com"] }] } };',
	);
	await run();
	assert.equal(profileAtSetup, PROFILE);
});

test("a project with no secrets empties the guest's profile, so a dropped secret does not linger", async (t) => {
	const { run } = await sandboxFor(t, BOTH);
	await run();
	assert.deepEqual(profileWrites, [""]);
});

test("placeholders that cannot be written are a warning, and the sandbox still starts", async (t) => {
	setEnv(t, { TEST_TOKEN: TOKEN });
	const { run } = await sandboxFor(t, ONE_SECRET);
	profileExit = 1;
	const said = t.mock.method(console, "error", () => {});
	await run();
	const lines = said.mock.calls.map((call) => String(call.arguments[0]));
	assert.ok(
		lines.includes(
			"warning: could not set the secret placeholders in the guest (read-only)",
		),
		lines.join("\n"),
	);
});
