import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { limaHome } from "../config.ts";
import { exists, writeAtomic } from "../fs.ts";
import { fencePaths, qemuPid } from "../network/fence.ts";
import { unixConnectAddress } from "../network/socat.ts";
import {
	INSTANCE_PREFIX,
	isPlaypenInstance,
	sandboxFromInstance,
} from "../session/identity.ts";
import {
	attach,
	type CaptureResult,
	type Collected,
	capture,
	captureBuffer,
	feed,
	mustSucceed,
} from "../sh.ts";
import { sleep } from "../time.ts";

/** Subset of `limactl list --format json` we rely on. */
export interface Instance {
	name: string;
	status: string;
	dir: string;
	vmType: string;
	cpus: number;
	memory: number;
	disk: number;
}

const LIMACTL = "limactl";

function parseInstance(value: unknown): Instance | null {
	if (typeof value !== "object" || value === null) return null;
	const o = value as Record<string, unknown>;
	if (typeof o.name !== "string") return null;
	return {
		name: o.name,
		status: typeof o.status === "string" ? o.status : "Unknown",
		dir: typeof o.dir === "string" ? o.dir : "",
		vmType: typeof o.vmType === "string" ? o.vmType : "",
		cpus: typeof o.cpus === "number" ? o.cpus : 0,
		memory: typeof o.memory === "number" ? o.memory : 0,
		disk: typeof o.disk === "number" ? o.disk : 0,
	};
}

/**
 * Every instance's name, from Lima's directory listing alone. `--quiet` lists
 * them without inspecting any, and inspecting one stats each of its mounts'
 * locations on the host, which a hung masking view blocks.
 */
export async function names(): Promise<string[]> {
	const { stdout } = mustSucceed(
		"limactl list",
		await capture(LIMACTL, ["list", "--quiet"]),
	);
	return stdout.split("\n").filter((line) => line.trim() !== "");
}

/**
 * Inspects only the instance named, so another instance's hung masking view
 * cannot block it. Lima exits non-zero for a name with no instance directory,
 * so that is checked first; one whose directory has no lima.yaml it still
 * reports, as Broken. Throws when limactl itself fails.
 */
export async function get(name: string): Promise<Instance | null> {
	if (!(await exists(join(limaHome(), name)))) return null;
	const { stdout } = mustSucceed(
		"limactl list",
		await capture(LIMACTL, ["list", "--format", "json", name]),
	);
	return (
		stdout
			.split("\n")
			.flatMap((line) => {
				try {
					const parsed = parseInstance(JSON.parse(line));
					return parsed ? [parsed] : [];
				} catch {
					return [];
				}
			})
			.find((instance) => instance.name === name) ?? null
	);
}

/**
 * Only used to bake a base. A healthy bake takes ~75s with KVM, ~10 minutes
 * without; `--timeout` is what ends one whose provisioning has failed, so it
 * is not raised any further than that.
 */
export async function createAndStart(
	name: string,
	templatePath: string,
): Promise<void> {
	// --tty=false: limactl otherwise prompts to edit the template.
	const code = await attach(LIMACTL, [
		"start",
		`--name=${name}`,
		"--tty=false",
		"--timeout=20m",
		templatePath,
	]);
	if (code !== 0)
		throw new Error(`limactl start failed for ${name} (exit ${code})`);
}

/**
 * Near-free on a reflinking filesystem. `clone` refuses a running source, and
 * without --tty=false it prompts and then starts the copy.
 */
export async function clone(source: string, target: string): Promise<void> {
	assertOurs("clone into", target);
	mustSucceed(
		"limactl clone",
		await capture(LIMACTL, ["clone", "--tty=false", source, target]),
	);
}

/**
 * The instance's own lima.yaml, which it boots from, or undefined when there is
 * none to read.
 */
export async function readConfig(name: string): Promise<string | undefined> {
	return readFile(configPath(name), "utf8").catch(() => undefined);
}

/**
 * The port Lima forwards to the guest's ssh, reassigned on every start, so
 * read once the instance is up. From the `ssh.config` Lima (2.2.0) writes on
 * each start rather than `limactl list`, which stats every mount's location
 * and so fails on a dead masking view and blocks on a hung one.
 */
export async function sshPort(name: string): Promise<number> {
	const path = join(limaHome(), name, "ssh.config");
	const config = await readFile(path, "utf8");
	const port = Number(/^\s*Port (\d+)$/m.exec(config)?.[1]);
	if (!Number.isInteger(port) || port <= 0) {
		throw new Error(`cannot read the ssh port of ${name}: no Port in ${path}`);
	}
	return port;
}

/** Takes effect when the instance next boots; Lima refuses a running one. */
export async function setMemory(name: string, gib: number): Promise<void> {
	assertOurs("edit", name);
	mustSucceed(
		"limactl edit",
		await capture(LIMACTL, ["edit", "--tty=false", `--memory=${gib}`, name]),
	);
}

/**
 * Replaces the one match of `pattern` in a stopped instance's lima.yaml, which
 * Lima reads when it boots. `limactl edit` cannot express playpen's mounts: its
 * mount flags put every directory at its own path in the guest, and `--set`
 * would need the paths interpolated into a yq expression, since Lima's yq has
 * env operations disabled. Replaced whole, so a reader holding the file never
 * sees it half-written. `pattern` must be global, since `matchAll` throws on
 * one that is not.
 */
export async function rewriteConfig(
	name: string,
	pattern: RegExp,
	replacement: string,
	what: string,
): Promise<void> {
	assertOurs("edit", name);
	const path = configPath(name);
	const yaml = await readFile(path, "utf8");
	const found = [...yaml.matchAll(pattern)].length;
	if (found !== 1) {
		throw new Error(`${path} has ${found} ${what}, expected 1`);
	}
	await writeAtomic(
		path,
		yaml.replace(pattern, () => replacement),
	);
}

function configPath(name: string): string {
	return join(limaHome(), name, "lima.yaml");
}

/**
 * Checked here rather than trusting callers to have gone through
 * `instanceName()`: these operations destroy VMs, so the check belongs at the
 * dangerous boundary.
 */
function assertOurs(operation: string, name: string): void {
	if (!name.startsWith(INSTANCE_PREFIX)) {
		throw new Error(
			`refusing to ${operation} "${name}": not a playpen instance (must start with "${INSTANCE_PREFIX}")`,
		);
	}
}

/** How long a qemu gets to go after the SIGKILL a force stop sends it. */
const KILL_WINDOW_MS = 10_000;

/**
 * A force stop is checked: `limactl stop -f` exits 0 having killed nothing
 * when it cannot inspect the instance, such as one with a dead masking view
 * still at a mount's location. So a qemu still running after it, by its pid
 * file and /proc, is killed here and waited for.
 */
export async function stop(name: string, force = false): Promise<void> {
	assertOurs("stop", name);
	const args = force ? ["stop", "-f", name] : ["stop", name];
	mustSucceed("limactl stop", await capture(LIMACTL, args));
	if (force) await killQemu(name);
}

async function killQemu(name: string): Promise<void> {
	const pid = await qemuPid(name);
	if (pid === null) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
		throw err;
	}
	const deadline = Date.now() + KILL_WINDOW_MS;
	while ((await qemuPid(name)) === pid) {
		if (Date.now() > deadline)
			throw new Error(`qemu (pid ${pid}) of ${name} survived SIGKILL`);
		await sleep(100);
	}
}

export async function remove(name: string): Promise<void> {
	assertOurs("delete", name);
	mustSucceed("limactl delete", await capture(LIMACTL, ["delete", "-f", name]));
}

/**
 * Quote `value` the way `github.com/mattn/go-shellwords` reads it, which is how
 * Lima splits `$SSH` into a command (pkg/sshutil/sshutil.go). Inside double
 * quotes it treats backslash as an escape and everything else -- spaces, single
 * quotes, backticks, `$(` -- as literal text.
 */
function shellwordsQuote(value: string): string {
	return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/** Quote for the `/bin/sh -c` that ssh runs a ProxyCommand through. */
function shQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The `SSH` value that reaches a fenced guest through its control socket.
 *
 * `limactl shell` runs `$SSH` in place of `ssh`, so this is how a session
 * outside the fence connects once Lima's own multiplexed connection is gone.
 * Lima passes `-F /dev/null`, so there is no ssh config file to put this in.
 * The socket path is parsed three times on the way down -- by Lima's splitter,
 * by the shell ssh hands the ProxyCommand to, and by socat's address parser --
 * and is quoted for each.
 */
export function sshThroughControl(controlSocket: string): string {
	const address = shQuote(unixConnectAddress(controlSocket));
	// ssh expands %h, %p and friends in a ProxyCommand and refuses one it does
	// not recognize, so a literal percent has to be doubled.
	const proxy = `ProxyCommand=socat - ${address}`.replaceAll("%", "%%");
	return `ssh -o ${shellwordsQuote(proxy)}`;
}

/**
 * Absent until the sandbox's network helper has published one, and absent
 * entirely for the unfenced base image, so an ordinary Lima connection is what
 * happens when there is no fence to cross.
 */
async function controlSocket(name: string): Promise<string | null> {
	if (!isPlaypenInstance(name)) return null;
	let path: string;
	try {
		path = fencePaths(sandboxFromInstance(name)).control;
	} catch {
		return null;
	}
	return (await exists(path)) ? path : null;
}

/**
 * Never used for `limactl start`, which the helper runs from inside the fence
 * where the ssh port is reachable directly and the control socket does not yet
 * exist.
 */
async function shellEnv(name: string): Promise<NodeJS.ProcessEnv> {
	const socket = await controlSocket(name);
	if (socket === null) return process.env;
	return { ...process.env, SSH: sshThroughControl(socket) };
}

/**
 * Run a script inside a guest, with its stdout captured as bytes so a tar can
 * travel this way. Here rather than at each call site so `limactl` and its
 * argument shape stay in this file.
 *
 * From `/`: without a workdir, Lima matches the host's cwd against every
 * mount, resolving each location on the host, and may `cd` into a share; a
 * hung masking view blocks either.
 */
export async function runScript(
	name: string,
	script: string,
	opts: {
		root?: boolean;
		input?: string | Uint8Array;
		/** Positional parameters for the script, so values never become syntax. */
		args?: readonly string[];
	} = {},
): Promise<Collected> {
	const params = opts.args === undefined ? [] : ["bash", ...opts.args];
	const shell = opts.root
		? ["sudo", "bash", "-c", script, ...params]
		: ["bash", "-c", script, ...params];
	return captureBuffer(
		LIMACTL,
		["shell", "--workdir=/", name, ...shell],
		{ env: await shellEnv(name) },
		opts.input,
	);
}

export async function shell(
	name: string,
	workdir: string,
	command: readonly string[],
): Promise<number> {
	return attach(LIMACTL, ["shell", `--workdir=${workdir}`, name, ...command], {
		env: await shellEnv(name),
	});
}

/**
 * `limactl shell` with `input` on its stdin, so a tar or a credentials file
 * travels through a pipe rather than argv.
 */
export async function shellInput(
	name: string,
	command: readonly string[],
	input: string | Uint8Array,
): Promise<CaptureResult> {
	return feed(LIMACTL, ["shell", name, ...command], input, {
		env: await shellEnv(name),
	});
}

export function isRunning(instance: Instance | null): boolean {
	return instance?.status === "Running";
}

export function isStopped(instance: Instance): boolean {
	return instance.status === "Stopped";
}
