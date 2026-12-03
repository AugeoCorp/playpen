import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	get,
	names,
	rewriteConfig,
	runScript,
	sshPort,
	sshThroughControl,
	stop,
} from "./client.ts";

/**
 * The value below is read by three parsers on its way to a socket: Lima splits
 * `$SSH` into a command, ssh expands percent tokens and hands the ProxyCommand
 * to `/bin/sh`, and socat splits the address it ends up with. The expected
 * strings here are spelled out in full because the escaping is the behaviour --
 * anything that survives all three layers is what these pin down.
 */

test("a plain socket path needs no escaping at all", () => {
	assert.equal(
		sshThroughControl("/home/ana/.local/share/playpen/net/api-ab12/x.sock"),
		`ssh -o "ProxyCommand=socat - 'UNIX-CONNECT:/home/ana/.local/share/playpen/net/api-ab12/x.sock'"`,
	);
});

test("a path with a space and a single quote survives all three parsers", () => {
	assert.equal(
		sshThroughControl("/home/it's me/my box/control.sock"),
		`ssh -o "ProxyCommand=socat - 'UNIX-CONNECT:/home/it\\\\'\\\\''s me/my box/control.sock'"`,
	);
});

test("a percent in the path is doubled, so ssh does not expand it", () => {
	assert.equal(
		sshThroughControl("/home/50%/control.sock"),
		`ssh -o "ProxyCommand=socat - 'UNIX-CONNECT:/home/50%%/control.sock'"`,
	);
});

test("a comma or a colon is escaped, since socat splits addresses on both", () => {
	assert.equal(
		sshThroughControl("/data/a,b/c:d/control.sock"),
		`ssh -o "ProxyCommand=socat - 'UNIX-CONNECT:/data/a\\\\,b/c\\\\:d/control.sock'"`,
	);
});

/** A temporary LIMA_HOME, restored and removed after the test. */
async function limaHomeFor(t: TestContext): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "playpen-client-"));
	const before = process.env.LIMA_HOME;
	process.env.LIMA_HOME = home;
	t.after(async () => {
		if (before === undefined) delete process.env.LIMA_HOME;
		else process.env.LIMA_HOME = before;
		await rm(home, { recursive: true, force: true });
	});
	return home;
}

test("an instance playpen did not make has its lima.yaml left as it was", async (t) => {
	const home = await limaHomeFor(t);
	const path = join(home, "default", "lima.yaml");
	await mkdir(join(home, "default"));
	await writeFile(path, '{"mounts": []}\n', "utf8");
	await assert.rejects(
		rewriteConfig("default", /"mounts": \[\]/g, '"mounts": [{}]', "mounts"),
		/refusing to edit "default": not a playpen instance/,
	);
	assert.equal(await readFile(path, "utf8"), '{"mounts": []}\n');
});

test("a lima.yaml with two matches is left as it was", async (t) => {
	const home = await limaHomeFor(t);
	const yaml = '{"mounts": [{"location": "/p"}, {"location": "/p"}]}\n';
	const path = join(home, "playpen-project", "lima.yaml");
	await mkdir(join(home, "playpen-project"));
	await writeFile(path, yaml, "utf8");
	await assert.rejects(
		rewriteConfig(
			"playpen-project",
			/\{"location": "\/p"\}/g,
			'{"location": "/q"}',
			"project share to move",
		),
		/has 2 project share to move, expected 1/,
	);
	assert.equal(await readFile(path, "utf8"), yaml);
});

/** A `limactl` that prints its arguments, one per line, and nothing else. */
const ECHO_LIMACTL = `#!/bin/sh
printf '%s\\n' "$@"
`;

test("a guest script runs from /, so Lima never resolves a share's location to pick a directory", async (t) => {
	const fake = await mkdtemp(join(tmpdir(), "playpen-limactl-"));
	const path = process.env.PATH;
	t.after(async () => {
		process.env.PATH = path;
		await rm(fake, { recursive: true, force: true });
	});
	await writeFile(join(fake, "limactl"), ECHO_LIMACTL);
	await chmod(join(fake, "limactl"), 0o755);
	process.env.PATH = `${fake}:${path}`;

	const result = await runScript("box", "true");

	assert.deepEqual(result.stdout.toString("utf8").split("\n").slice(0, 3), [
		"shell",
		"--workdir=/",
		"box",
	]);
});

/** An instance directory holding `ssh.config` as Lima wrote it on start. */
async function instanceWithSshConfig(
	t: TestContext,
	config: string,
): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "playpen-lima-home-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const saved = process.env.LIMA_HOME;
	process.env.LIMA_HOME = home;
	t.after(() => {
		process.env.LIMA_HOME = saved;
	});
	await mkdir(join(home, "playpen-api-ab12"));
	await writeFile(join(home, "playpen-api-ab12", "ssh.config"), config);
	return "playpen-api-ab12";
}

test("the ssh port is read from the ssh.config Lima writes on start", async (t) => {
	const instance = await instanceWithSshConfig(
		t,
		[
			"Host lima-playpen-api-ab12",
			'  IdentityFile "/home/ana/.lima/_config/user"',
			"  User ana",
			"  Hostname 127.0.0.1",
			"  Port 35265",
			"",
		].join("\n"),
	);
	assert.equal(await sshPort(instance), 35265);
});

test("an ssh.config with no port is refused, naming the file, rather than read as port 0", async (t) => {
	const instance = await instanceWithSshConfig(
		t,
		"Host lima-playpen-api-ab12\n  Hostname 127.0.0.1\n",
	);
	await assert.rejects(
		sshPort(instance),
		/no Port in .*playpen-api-ab12\/ssh\.config/,
	);
});

/**
 * A scratch Lima home holding `instance`'s directory, and a `limactl` on PATH
 * that runs `script` and logs its arguments to `limactl.log` beside it.
 */
async function fakeLima(
	t: TestContext,
	instance: string,
	script: string,
): Promise<{ home: string; log: string }> {
	const root = await mkdtemp(join(tmpdir(), "playpen-fake-lima-"));
	const saved = { home: process.env.LIMA_HOME, path: process.env.PATH };
	t.after(async () => {
		process.env.LIMA_HOME = saved.home;
		process.env.PATH = saved.path;
		await rm(root, { recursive: true, force: true });
	});
	const home = join(root, "lima");
	await mkdir(join(home, instance), { recursive: true });
	const log = join(root, "limactl.log");
	await writeFile(
		join(root, "limactl"),
		`#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n${script}`,
	);
	await chmod(join(root, "limactl"), 0o755);
	process.env.LIMA_HOME = home;
	process.env.PATH = `${root}:${saved.path}`;
	return { home, log };
}

test("an instance is inspected by name alone, so another instance's mounts are never statted", async (t) => {
	const { log } = await fakeLima(
		t,
		"playpen-api-ab12",
		`echo '{"name":"playpen-api-ab12","status":"Running"}'`,
	);
	const instance = await get("playpen-api-ab12");
	assert.equal(instance?.status, "Running");
	assert.equal(
		await readFile(log, "utf8"),
		"list --format json playpen-api-ab12\n",
	);
});

test("an instance with no directory is none, without asking Lima, which fails on an unknown name", async (t) => {
	const { log } = await fakeLima(t, "playpen-api-ab12", "exit 1");
	assert.equal(await get("playpen-web-cd34"), null);
	await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" });
});

test("instance names are listed without inspecting any instance", async (t) => {
	const { log } = await fakeLima(
		t,
		"playpen-api-ab12",
		"printf 'playpen-api-ab12\\nplaypen-web-cd34\\n'",
	);
	assert.deepEqual(await names(), ["playpen-api-ab12", "playpen-web-cd34"]);
	assert.equal(await readFile(log, "utf8"), "list --quiet\n");
});

/** A process that reads, in /proc, as the qemu Lima started for `instance`. */
async function qemuOf(
	t: TestContext,
	home: string,
	instance: string,
): Promise<ReturnType<typeof spawn>> {
	const pidFile = join(await realpath(home), instance, "qemu.pid");
	const qemu = spawn(
		process.execPath,
		["-e", "setInterval(() => {}, 60_000)", "--", "-pidfile", pidFile],
		{ argv0: "qemu-system-x86_64", stdio: "ignore" },
	);
	t.after(() => qemu.kill("SIGKILL"));
	await once(qemu, "spawn");
	await writeFile(pidFile, `${qemu.pid}\n`);
	return qemu;
}

test("a force stop that leaves qemu running, as Lima's does when it cannot inspect the instance, kills it", {
	timeout: 15_000,
}, async (t) => {
	const { home } = await fakeLima(t, "playpen-api-ab12", "exit 0");
	const qemu = await qemuOf(t, home, "playpen-api-ab12");
	const exited = once(qemu, "exit");
	await stop("playpen-api-ab12", true);
	assert.deepEqual(await exited, [null, "SIGKILL"]);
});
