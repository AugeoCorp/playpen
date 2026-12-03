import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runScript, sshPort, sshThroughControl } from "./client.ts";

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
