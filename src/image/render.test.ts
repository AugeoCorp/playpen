import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { baseImage } from "./base.ts";
import {
	type ImageOptions,
	imageHash,
	maskScript,
	renderBase,
} from "./render.ts";

const PEM = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";

const opts: ImageOptions = {
	cpus: 2,
	memory: "2GiB",
	disk: "8GiB",
	mountType: "virtiofs",
};

test("the template keeps Lima from answering the guest's name lookups from inside the fence", () => {
	const { template } = renderBase(baseImage(PEM), opts);
	assert.deepEqual(template.hostResolver, { enabled: false });
});

test("the template keeps Lima from copying the host's proxy variables into the guest", () => {
	const { template } = renderBase(baseImage(PEM), opts);
	assert.equal(template.propagateProxyEnv, false);
});

test("a different CA certificate gives a different image hash, so an old base is rebuilt", () => {
	const other = PEM.replace("AAAA", "BBBB");
	assert.notEqual(imageHash(baseImage(PEM)), imageHash(baseImage(other)));
	assert.equal(imageHash(baseImage(PEM)), imageHash(baseImage(PEM)));
});

const MOUNT = "/home/u/proj";

test("every entry is quoted into the loop", () => {
	assert.match(
		maskScript(MOUNT, ["node_modules", ".env", "it's"]),
		/^for rel in 'node_modules' '\.env' 'it'\\''s'; do$/m,
	);
});

interface Guest {
	project: string;
	storage: string;
	bin: string;
	mountLog: string;
}

/**
 * A project directory and the guest's storage under a disposable root, with
 * `mount` and `mountpoint` standing in for the real ones. Each run is a fresh
 * boot: nothing is mounted yet. `mount --bind` refuses a store of the other
 * kind, as the kernel does, and records what it bound.
 */
async function fakeGuest(t: TestContext): Promise<Guest> {
	const root = await mkdtemp(join(tmpdir(), "playpen-masks-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const guest = {
		project: join(root, "project"),
		storage: join(root, "storage"),
		bin: join(root, "bin"),
		mountLog: join(root, "mounts"),
	};
	await mkdir(guest.project);
	await mkdir(guest.bin);
	await writeFile(join(guest.bin, "mountpoint"), "#!/bin/bash\nexit 1\n", {
		mode: 0o755,
	});
	await writeFile(
		join(guest.bin, "mount"),
		[
			"#!/bin/bash",
			'store="$2" target="$3"',
			'kind() { if [ -d "$1" ]; then echo directory; else echo file; fi; }',
			'if [ "$(kind "$store")" != "$(kind "$target")" ]; then',
			'  echo "mount: cannot bind $store over $target: not the same kind" >&2',
			"  exit 32",
			"fi",
			`printf '%s\\t%s\\n' "$store" "$target" >> '${guest.mountLog}'`,
		].join("\n"),
		{ mode: 0o755 },
	);
	return guest;
}

function applyMasks(guest: Guest, masks: string[]): void {
	const script = maskScript(guest.project, masks).replaceAll(
		"/var/lib/playpen",
		guest.storage,
	);
	const result = spawnSync("bash", [], {
		input: script,
		encoding: "utf8",
		env: { ...process.env, PATH: `${guest.bin}:${process.env.PATH}` },
	});
	assert.equal(result.status, 0, `the mask script failed: ${result.stderr}`);
}

/** The store most recently bound over the entry. */
async function boundStore(guest: Guest, entry: string): Promise<string> {
	const target = join(guest.project, entry);
	const binds = (await readFile(guest.mountLog, "utf8"))
		.trim()
		.split("\n")
		.map((line) => line.split("\t"))
		.filter(([, boundTarget]) => boundTarget === target);
	const store = binds.at(-1)?.[0];
	assert.ok(store, `nothing was bound over ${entry}`);
	return store;
}

test("a masked file is covered by an empty file", async (t) => {
	const guest = await fakeGuest(t);
	await writeFile(join(guest.project, ".env"), "TOKEN=host\n");
	applyMasks(guest, [".env"]);
	const store = await boundStore(guest, ".env");
	assert.equal(await readFile(store, "utf8"), "");
});

test("a masked file keeps what the guest wrote when the mask is applied again", async (t) => {
	const guest = await fakeGuest(t);
	await writeFile(join(guest.project, ".env"), "TOKEN=host\n");
	applyMasks(guest, [".env"]);
	await writeFile(await boundStore(guest, ".env"), "TOKEN=guest\n");
	applyMasks(guest, [".env"]);
	assert.equal(
		await readFile(await boundStore(guest, ".env"), "utf8"),
		"TOKEN=guest\n",
	);
});

test("a file inside what used to be a masked file can be masked", async (t) => {
	const guest = await fakeGuest(t);
	await writeFile(join(guest.project, "config"), "");
	applyMasks(guest, ["config"]);
	await rm(join(guest.project, "config"));
	await mkdir(join(guest.project, "config"));
	await writeFile(join(guest.project, "config", "local"), "");
	applyMasks(guest, ["config/local"]);
	assert.equal(
		await readFile(await boundStore(guest, "config/local"), "utf8"),
		"",
	);
});

test("a file that used to be a directory holding a masked file can be masked", async (t) => {
	const guest = await fakeGuest(t);
	await mkdir(join(guest.project, "config"));
	await writeFile(join(guest.project, "config", "local"), "");
	applyMasks(guest, ["config/local"]);
	await rm(join(guest.project, "config"), { recursive: true });
	await writeFile(join(guest.project, "config"), "");
	applyMasks(guest, ["config"]);
	assert.equal(await readFile(await boundStore(guest, "config"), "utf8"), "");
});
