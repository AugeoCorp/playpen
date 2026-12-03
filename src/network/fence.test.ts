import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	access,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { self } from "../session/proc.ts";
import { fakeQemu } from "../testing/fakeqemu.ts";
import {
	classifyFence,
	clearFence,
	fencePaths,
	isHelperFor,
	isQemuFor,
	liveHelper,
	policyStamp,
	qemuRunning,
	readPolicy,
	writeHelper,
	writePolicy,
} from "./fence.ts";

const OURS = "net:[4026531840]";
const THEIRS = "net:[4026532999]";

const helper = {
	pid: 42,
	start: "999",
	boot: "b",
	gatekeeperPort: 1234,
	ready: true,
	egress: true,
	policy: "1:2",
};

test("a sandbox's sockets and logs live together under the data directory", () => {
	const before = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = "/data";
	try {
		const paths = fencePaths("api-abc123");
		assert.equal(paths.dir, join("/data", "playpen", "net", "api-abc123"));
		assert.equal(paths.egress, join(paths.dir, "egress.sock"));
		assert.equal(paths.control, join(paths.dir, "control.sock"));
		assert.equal(paths.policy, join(paths.dir, "policy.json"));
	} finally {
		process.env.XDG_DATA_HOME = before;
	}
});

test("a sandbox name that would escape the runtime directory is refused", () => {
	for (const name of ["../evil", "a/b", "", ".", "-leading", "Upper", "a b"]) {
		assert.throws(
			() => fencePaths(name),
			/invalid sandbox name/,
			`expected ${JSON.stringify(name)} to be refused`,
		);
	}
});

test("no qemu means the sandbox is stopped, whatever else is running", () => {
	assert.equal(
		classifyFence({ guestNetNs: null, ourNetNs: OURS, helper }),
		"stopped",
	);
});

test("qemu in another network namespace with a ready helper is sealed", () => {
	assert.equal(
		classifyFence({ guestNetNs: THEIRS, ourNetNs: OURS, helper }),
		"sealed",
	);
});

test("a fenced VM whose helper died has nothing answering its egress", () => {
	assert.equal(
		classifyFence({ guestNetNs: THEIRS, ourNetNs: OURS, helper: undefined }),
		"sealed-no-gatekeeper",
	);
});

test("a fenced VM whose guest never reached the gatekeeper is sealed with no egress", () => {
	assert.equal(
		classifyFence({
			guestNetNs: THEIRS,
			ourNetNs: OURS,
			helper: { ...helper, egress: false },
		}),
		"sealed-no-egress",
	);
});

test("a helper that has not finished starting does not count as a gatekeeper", () => {
	assert.equal(
		classifyFence({
			guestNetNs: THEIRS,
			ourNetNs: OURS,
			helper: { ...helper, ready: false, egress: false },
		}),
		"sealed-no-gatekeeper",
	);
});

test("qemu in our own network namespace is unsealed, helper or not", () => {
	assert.equal(
		classifyFence({ guestNetNs: OURS, ourNetNs: OURS, helper }),
		"unsealed",
	);
});

/** The data directory the fence writes under, pointed somewhere disposable. */
async function dataDir(t: TestContext): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "playpen-fence-"));
	const before = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = root;
	t.after(async () => {
		process.env.XDG_DATA_HOME = before;
		await rm(root, { recursive: true, force: true });
	});
}

test("a policy that has not been written yet stamps differently from one that has", async (t) => {
	await dataDir(t);
	assert.equal(await policyStamp("api-abc123"), "");
	await writePolicy("api-abc123", {
		allow: [],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
	assert.notEqual(await policyStamp("api-abc123"), "");
});

test("rewriting a policy with different hosts changes its stamp", async (t) => {
	await dataDir(t);
	await writePolicy("api-abc123", {
		allow: [],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
	const before = await policyStamp("api-abc123");
	await writePolicy("api-abc123", {
		allow: ["example.com:443"],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
	assert.notEqual(await policyStamp("api-abc123"), before);
});

test("writing a policy says whether it changed what was already on disk", async (t) => {
	await dataDir(t);
	const policy = {
		allow: ["example.com:443"],
		mode: "enforce",
		ports: [],
		secrets: [],
	} as const;
	assert.equal(await writePolicy("api-abc123", policy), true);
	assert.equal(await writePolicy("api-abc123", policy), false);
	assert.equal(
		await writePolicy("api-abc123", {
			allow: [],
			mode: "enforce",
			ports: [],
			secrets: [],
		}),
		true,
	);
});

test("the ports a policy forwards come back from policy.json as they were written", async (t) => {
	await dataDir(t);
	const policy = {
		allow: ["localhost:5000"],
		mode: "enforce",
		ports: [{ host: 5000, guest: 4321 }],
		secrets: [],
	} as const;
	await writePolicy("api-abc123", policy);
	assert.deepEqual(await readPolicy("api-abc123"), policy);
});

test("the secrets a policy carries come back from policy.json as they were written", async (t) => {
	await dataDir(t);
	const policy = {
		allow: ["api.github.com", "github.com"],
		mode: "enforce",
		ports: [],
		secrets: [{ env: "GH_TOKEN", hosts: ["api.github.com", "github.com"] }],
	} as const;
	await writePolicy("api-abc123", policy);
	assert.deepEqual(await readPolicy("api-abc123"), policy);
});

/** A policy.json written by hand rather than by `writePolicy`. */
async function policyWith(fields: {
	ports?: unknown;
	secrets?: unknown;
}): Promise<void> {
	await writePolicy("api-abc123", {
		allow: [],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
	await writeFile(
		fencePaths("api-abc123").policy,
		JSON.stringify({
			allow: [],
			mode: "enforce",
			ports: [],
			secrets: [],
			...fields,
		}),
	);
}

const policyWithPorts = (ports: unknown) => policyWith({ ports });
const policyWithSecrets = (secrets: unknown) => policyWith({ secrets });

test("a policy.json whose ports are not all port numbers is refused, since the guest runs them as root", async (t) => {
	await dataDir(t);
	await policyWithPorts([{ host: 5000, guest: "4321; reboot" }]);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`ports\[0\]\.guest` must be a port from 1 to 65535/,
	);
	await policyWithPorts([{ host: 5000 }]);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`ports\[0\]\.guest` must be a port from 1 to 65535/,
	);
	await policyWithPorts([{ host: 0, guest: 4321 }]);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`ports\[0\]\.host` must be a port from 1 to 65535/,
	);
	await policyWithPorts("5000");
	await assert.rejects(
		readPolicy("api-abc123"),
		/`ports` must be an array of \{ host, guest \}/,
	);
});

test("a port in policy.json reaches the helper as its host and guest numbers alone, whatever else the entry holds", async (t) => {
	await dataDir(t);
	await policyWithPorts([{ host: 5000, guest: 4321, command: "; reboot" }]);
	const { ports } = await readPolicy("api-abc123");
	assert.deepEqual(ports, [{ host: 5000, guest: 4321 }]);
});

test("a policy.json port that is not an object is refused by its position", async (t) => {
	await dataDir(t);
	const path = fencePaths("api-abc123").policy;
	await policyWithPorts([null]);
	await assert.rejects(readPolicy("api-abc123"), {
		message: `${path}: \`ports[0]\` must be { host, guest }`,
	});
	await policyWithPorts([{ host: 5000, guest: 4321 }, 22]);
	await assert.rejects(readPolicy("api-abc123"), {
		message: `${path}: \`ports[1]\` must be { host, guest }`,
	});
});

test("a policy.json with no ports at all is refused rather than read as forwarding nothing", async (t) => {
	await dataDir(t);
	await policyWithPorts(undefined);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`ports` must be an array of \{ host, guest \}/,
	);
});

test("a policy.json whose secrets are malformed is refused", async (t) => {
	await dataDir(t);
	await policyWithSecrets([{ env: "gh token", hosts: ["github.com"] }]);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`secrets\[0\]\.env` must be an environment variable name/,
	);
	await policyWithSecrets([{ env: "GH_TOKEN", hosts: [] }]);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`secrets\[0\]\.hosts` must name at least one host/,
	);
	await policyWithSecrets([{ env: "GH_TOKEN", hosts: ["github.com:443"] }]);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`secrets\[0\]\.hosts\[0\]` must be a hostname without a port/,
	);
	await policyWithSecrets([{ env: "GH_TOKEN", hosts: ["10.0.0.5"] }]);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`secrets\[0\]\.hosts\[0\]` must be a hostname without a port/,
	);
	await policyWithSecrets("GH_TOKEN");
	await assert.rejects(
		readPolicy("api-abc123"),
		/`secrets` must be an array of \{ env, hosts \}/,
	);
});

test("a policy.json that was never written is refused, naming it, rather than read as no policy", async (t) => {
	await dataDir(t);
	await assert.rejects(readPolicy("api-abc123"), {
		message: `${fencePaths("api-abc123").policy} does not exist`,
	});
});

test("a policy.json with no secrets at all is refused rather than read as injecting nothing", async (t) => {
	await dataDir(t);
	await policyWithSecrets(undefined);
	await assert.rejects(
		readPolicy("api-abc123"),
		/`secrets` must be an array of \{ env, hosts \}/,
	);
});

test("a running helper is found by the record it wrote", async (t) => {
	await dataDir(t);
	await mkdir(fencePaths("api-abc123").dir, { recursive: true });
	const record = { ...helper, ...(await self()) };
	await writeHelper("api-abc123", record);
	assert.deepEqual(await liveHelper("api-abc123"), record);
});

test("a helper that wrote its record before the policy field existed is still found, with no policy applied yet", async (t) => {
	await dataDir(t);
	await mkdir(fencePaths("api-abc123").dir, { recursive: true });
	const { policy: _, ...older } = { ...helper, ...(await self()) };
	await writeFile(fencePaths("api-abc123").helper, JSON.stringify(older));
	assert.deepEqual(await liveHelper("api-abc123"), { ...older, policy: "" });
});

test("a sandbox with no helper.json has no helper", async (t) => {
	await dataDir(t);
	assert.equal(await liveHelper("api-abc123"), undefined);
});

test("a helper.json that is not a helper record is refused, naming the file and the key, rather than read as no helper", async (t) => {
	await dataDir(t);
	await mkdir(fencePaths("api-abc123").dir, { recursive: true });
	await writeFile(
		fencePaths("api-abc123").helper,
		JSON.stringify({ ...helper, ...(await self()), ready: "yes" }),
	);
	await assert.rejects(liveHelper("api-abc123"), {
		name: "UnreadableRecord",
		message: `${fencePaths("api-abc123").helper}: \`ready\` Invalid input: expected boolean, received string`,
	});
});

test("a helper.json that is not JSON is refused, naming the file, rather than read as no helper", async (t) => {
	await dataDir(t);
	await mkdir(fencePaths("api-abc123").dir, { recursive: true });
	await writeFile(fencePaths("api-abc123").helper, '{"pid": ');
	await assert.rejects(liveHelper("api-abc123"), (err: Error) =>
		err.message.startsWith(`${fencePaths("api-abc123").helper}: `),
	);
});

test("a network helper is known by the command, sandbox and instance its argv ends with, whatever ran it", () => {
	assert.equal(
		isHelperFor(
			[
				"/usr/bin/node",
				"--experimental-strip-types",
				"/opt/playpen/src/cli.ts",
				"__net-helper",
				"api-abc123",
				"playpen-api-abc123",
			],
			"api-abc123",
			"playpen-api-abc123",
		),
		true,
	);
});

test("another sandbox's helper, or this sandbox's inside half, is not its helper", () => {
	const cli = ["/usr/bin/node", "/opt/playpen/src/cli.ts"];
	assert.equal(
		isHelperFor(
			[...cli, "__net-helper", "web-def456", "playpen-web-def456"],
			"api-abc123",
			"playpen-api-abc123",
		),
		false,
	);
	assert.equal(
		isHelperFor(
			[...cli, "__net-inside", "api-abc123", "playpen-api-abc123"],
			"api-abc123",
			"playpen-api-abc123",
		),
		false,
	);
});

/** helper.json as another playpen left it, and the sockets its fence left. */
async function fenceLeftBehind(): Promise<void> {
	const paths = fencePaths("api-abc123");
	await mkdir(paths.dir, { recursive: true });
	await writeFile(paths.helper, '{"pid": ');
	await writeFile(paths.egress, "");
	await writeFile(paths.control, "");
}

async function gone(path: string): Promise<boolean> {
	return access(path).then(
		() => false,
		() => true,
	);
}

test("clearing a fence whose VM is gone removes helper.json and its sockets, so the next start begins clean", async (t) => {
	await dataDir(t);
	await fenceLeftBehind();
	await clearFence("api-abc123", "playpen-api-abc123");
	const paths = fencePaths("api-abc123");
	assert.deepEqual(
		{
			helper: await gone(paths.helper),
			egress: await gone(paths.egress),
			control: await gone(paths.control),
		},
		{ helper: true, egress: true, control: true },
	);
});

test("clearing a fence waits for a helper still running for it, found by its argv, to exit first", async (t) => {
	await dataDir(t);
	await fenceLeftBehind();
	const helper = spawn(process.execPath, [
		"-e",
		"setTimeout(() => {}, 500)",
		"__net-helper",
		"api-abc123",
		"playpen-api-abc123",
	]);
	await once(helper, "spawn");
	await clearFence("api-abc123", "playpen-api-abc123");
	assert.notEqual(helper.exitCode, null, "the helper was still running");
});

async function dirMode(path: string): Promise<number> {
	return (await stat(path)).mode & 0o777;
}

test("writePolicy leaves the fence directory readable only by its owner", async (t) => {
	await dataDir(t);
	await writePolicy("api-abc123", {
		allow: [],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
	assert.equal(await dirMode(fencePaths("api-abc123").dir), 0o700);
});

test("writePolicy tightens a fence directory a previous version left world-readable", async (t) => {
	await dataDir(t);
	const { dir } = fencePaths("api-abc123");
	await mkdir(dir, { recursive: true, mode: 0o755 });
	assert.equal(await dirMode(dir), 0o755);
	await writePolicy("api-abc123", {
		allow: [],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
	assert.equal(await dirMode(dir), 0o700);
});

const PID_FILE = "/home/ana/.lima/playpen-api-abc123/qemu.pid";

test("the qemu Lima started with this instance's pid file is recognized", () => {
	const cmdline = [
		"/usr/bin/qemu-system-x86_64",
		"-name",
		"lima-playpen-api-abc123",
		"-pidfile",
		PID_FILE,
		"",
	].join("\0");
	assert.equal(isQemuFor(cmdline, PID_FILE), true);
});

test("another instance's qemu, under a pid this one's file still names, is not mistaken for it", () => {
	const cmdline = [
		"/usr/bin/qemu-system-x86_64",
		"-name",
		"lima-playpen-web-def456",
		"-pidfile",
		"/home/ana/.lima/playpen-web-def456/qemu.pid",
		"",
	].join("\0");
	assert.equal(isQemuFor(cmdline, PID_FILE), false);
});

test("a process that merely names the pid file is not mistaken for qemu", () => {
	assert.equal(
		isQemuFor(`/usr/bin/cat\0-pidfile\0${PID_FILE}\0`, PID_FILE),
		false,
	);
});

test("an empty cmdline, as a zombie or an unreadable process reads, is not qemu", () => {
	assert.equal(isQemuFor("", PID_FILE), false);
});

const INSTANCE = "playpen-api-abc123";

/**
 * A Lima home holding only `INSTANCE`, and the path of its qemu.pid as Lima
 * passes it to qemu, with the home's symlinks resolved.
 */
async function limaHome(t: TestContext): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "playpen-lima-"));
	const before = process.env.LIMA_HOME;
	process.env.LIMA_HOME = home;
	t.after(async () => {
		process.env.LIMA_HOME = before;
		await rm(home, { recursive: true, force: true });
	});
	await mkdir(join(home, INSTANCE));
	return join(await realpath(home), INSTANCE, "qemu.pid");
}

test("the VM reads as running while the qemu its pid file names runs, with no lima.yaml or mount to inspect", async (t) => {
	const pidFile = await limaHome(t);
	await writeFile(pidFile, `${(await fakeQemu(t, pidFile)).pid}\n`);
	assert.equal(await qemuRunning(INSTANCE), true);
});

test("the VM reads as stopped once the qemu its pid file names has exited", async (t) => {
	const pidFile = await limaHome(t);
	const qemu = await fakeQemu(t, pidFile);
	await writeFile(pidFile, `${qemu.pid}\n`);
	qemu.kill("SIGKILL");
	await once(qemu, "exit");
	assert.equal(await qemuRunning(INSTANCE), false);
});

test("the VM reads as stopped when its pid file names a process that is not qemu", async (t) => {
	const pidFile = await limaHome(t);
	await writeFile(pidFile, `${process.pid}\n`);
	assert.equal(await qemuRunning(INSTANCE), false);
});

test("the VM reads as stopped when its pid file names another instance's qemu", async (t) => {
	const pidFile = await limaHome(t);
	const other = join(
		dirname(dirname(pidFile)),
		"playpen-web-def456",
		"qemu.pid",
	);
	await writeFile(pidFile, `${(await fakeQemu(t, other)).pid}\n`);
	assert.equal(await qemuRunning(INSTANCE), false);
});
