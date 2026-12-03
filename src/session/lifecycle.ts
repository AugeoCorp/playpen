import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaults, templatesDir } from "../config.ts";
import { ensureBase, findBase } from "../image/bake.ts";
import { baseImage } from "../image/base.ts";
import {
	maskScript,
	type ProjectMount,
	render,
	serialize,
} from "../image/render.ts";
import * as lima from "../lima/client.ts";
import { entryPattern } from "../lima/entry.ts";
import {
	bringUp,
	clearFence,
	fenceStatus,
	liveHelper,
	qemuRunning,
	settledFenceStatus,
} from "../network/fence.ts";
import {
	BUILTIN_ALLOW,
	NO_EGRESS_ADVICE,
	type Policy,
} from "../network/policy.ts";
import { confirm } from "../prompt.ts";
import { UnreadableRecord } from "../record.ts";
import { FUSEVIEW_VERSION } from "../share/build.ts";
import {
	liveView,
	mountedView,
	prepareView,
	unrecordedView,
} from "../share/platform.ts";
import {
	abandonView,
	readStopReason,
	sharesViewAsProject,
	VIEW_PROBE_TIMEOUT_MS,
	VIEW_STOP_REASONS,
	type ViewControl,
	type ViewFailure,
	viewPaths,
	writeStopReason,
	writeViewRecord,
	writeViewRequest,
} from "../share/view.ts";
import * as history from "./history.ts";
import { instanceName, sandboxName } from "./identity.ts";
import * as leases from "./leases.ts";
import { withLock } from "./lock.ts";
import { checkMount, checkReadOnlyMount } from "./mountguard.ts";
import {
	CONFIG_FILE,
	LEGACY_IGNORE_FILE,
	type LoadedNetwork,
} from "./projectconfig.ts";
import * as store from "./store.ts";
import { approveMounts, escapeUnshowable, loadTrustedConfig } from "./trust.ts";

export interface Sandbox {
	sandbox: string;
	instance: string;
	cwd: string;
}

/**
 * Keyed on the real path: on Fedora-derived hosts /home/<user> is a symlink to
 * /var/home/<user>, and the two spellings must not yield two sandboxes.
 */
export async function identify(cwd: string): Promise<Sandbox> {
	const real = await realpath(cwd);
	const sandbox = sandboxName(real);
	return { sandbox, instance: instanceName(sandbox), cwd: real };
}

function templatePath(sb: Sandbox): string {
	return join(templatesDir(), `${sb.sandbox}.yaml`);
}

function renderFor(
	sb: Sandbox,
	viewed: boolean,
): { yaml: string; hash: string } {
	const rendered = render(baseImage, {
		...defaults,
		mount: projectMount(sb, viewed),
	});
	return { yaml: `${serialize(rendered)}\n`, hash: rendered.contentHash };
}

/**
 * With masks, Lima shares the project's masking view, shown at the project's
 * own path, so the guest never reads a masked path. A sandbox that gains its
 * first mask or loses its last has this moved in its lima.yaml, by
 * `moveProjectShare`, rather than being rebuilt.
 */
function projectMount(sb: Sandbox, viewed: boolean): ProjectMount {
	if (!viewed) return { location: sb.cwd };
	return { location: viewPaths(sb.sandbox).mount, mountPoint: sb.cwd };
}

/** The project's entry in the clone's mounts, as `mountsFor` writes it. */
function projectShare(sb: Sandbox, viewed: boolean) {
	return { ...projectMount(sb, viewed), writable: true };
}

async function loadConfig(sb: Sandbox): Promise<{
	memory: number | undefined;
	masked: string[];
	mounts: string[];
	setup: string[];
	network: LoadedNetwork;
}> {
	const {
		memory,
		masked,
		mounts: requested,
		setup,
		network,
		rejected,
		rejectedMounts,
		rejectedSetup,
		rejectedNetwork,
		error,
		legacyIgnore,
		loaded,
	} = await loadTrustedConfig(sb.cwd, sb.sandbox);
	if (error) {
		console.error(
			`warning: ${CONFIG_FILE} not loaded (${escapeUnshowable(error)})`,
		);
		console.error(
			`  continuing with no masks and no setup; everything is shared over 9p.`,
		);
	}
	if (legacyIgnore) {
		console.error(
			`warning: ${LEGACY_IGNORE_FILE} is no longer read. Move its entries to`,
		);
		console.error(
			`  ${CONFIG_FILE}: export default { masked: ["node_modules"] }`,
		);
	}
	if (rejected.length > 0) {
		throw new Error(
			`cannot honour these \`masked\` entries, so the guest would read them: ${rejected.map((bad) => escapeUnshowable(JSON.stringify(bad))).join(", ")}\n` +
				"  each entry must be one path inside the project, relative to it: no leading /, no .., no globs, no leading or trailing spaces",
		);
	}
	for (const bad of rejectedMounts) {
		console.error(`warning: ignoring invalid \`mounts\` entry: ${bad}`);
	}
	for (const bad of rejectedSetup) {
		console.error(`warning: ignoring invalid \`setup\` entry: ${bad}`);
	}
	for (const bad of rejectedNetwork) {
		console.error(`warning: ignoring invalid \`network.allow\` entry: ${bad}`);
	}
	if (network.mode === "log") {
		console.error(
			`warning: network blocking is off for this project (\`network.mode\` is "log")`,
		);
		console.error(`  connections are recorded and allowed.`);
	}
	if (masked.length > 0) {
		console.error(`masking with guest-local storage: ${masked.join(", ")}`);
	}
	const hosts = network.allow.length;
	if (hosts > 0) {
		console.error(
			`allowing network access to ${hosts === 1 ? "1 host" : `${hosts} hosts`} named by this project`,
		);
	}
	for (const { host, guest } of network.ports) {
		console.error(
			`forwarding host port ${host} to the guest's localhost:${guest}`,
		);
	}
	for (const { env, hosts } of network.secrets) {
		console.error(`naming ${env} for ${hosts.join(", ")} (not injected yet)`);
	}
	// An unloaded config names nothing, and approving nothing would forget
	// every path approved before.
	const mounts = loaded ? await grantMounts(sb, requested) : [];
	if (mounts.length > 0) {
		console.error(
			`mounting read-only: ${mounts.map(escapeUnshowable).join(", ")}`,
		);
	}
	return { memory, masked, mounts, setup, network };
}

async function grantMounts(
	sb: Sandbox,
	requested: readonly string[],
): Promise<string[]> {
	const resolved: string[] = [];
	for (const entry of requested) {
		const result = await checkReadOnlyMount(entry, sb.cwd);
		if (!result.ok)
			console.error(`warning: ${escapeUnshowable(result.reason)}`);
		else if (!resolved.includes(result.path)) resolved.push(result.path);
	}
	return approveMounts(sb.sandbox, resolved);
}

/**
 * Must run after `applyMasks`: a mask is a bind mount over a directory inside
 * the project, so an install that ran first would write to the 9p share and
 * then be shadowed by the mount.
 *
 * Through a login shell rather than argv, against the rule elsewhere, because
 * an entry may use `&&` or redirection and because a login shell is what
 * activates mise -- otherwise an install uses the floor toolchain instead of
 * the one the project pinned.
 */
export async function runSetup(
	sb: Sandbox,
	setup: readonly string[],
): Promise<boolean> {
	for (const command of setup) {
		console.error(`setup: ${command}`);
		// stdin is the caller's: a step that prompts would hang `playpen run`,
		// and one that reads would eat input meant for the command after it.
		const code = await lima.shell(sb.instance, sb.cwd, [
			"bash",
			"-lc",
			`exec </dev/null; ${command}`,
		]);
		if (code !== 0) {
			console.error(`warning: setup step failed (exit ${code}): ${command}`);
			console.error(`  remaining steps skipped; re-run with: playpen setup`);
			return false;
		}
	}
	return true;
}

interface Template {
	yaml: string;
	hash: string;
	/** In GiB; undefined when the project names none, which leaves the VM's as it is. */
	memory: number | undefined;
	masks: string[];
	/** Approved and resolved, so these are exactly the paths Lima is given. */
	mounts: string[];
	setup: string[];
	network: LoadedNetwork;
}

/** Loads the project config, so it is read once per command and reused. */
async function renderTemplate(sb: Sandbox): Promise<Template> {
	const { memory, masked, mounts, setup, network } = await loadConfig(sb);
	return {
		...renderFor(sb, masked.length > 0),
		memory,
		masks: masked,
		mounts,
		setup,
		network,
	};
}

async function writeTemplate(sb: Sandbox, template: Template): Promise<void> {
	await mkdir(templatesDir(), { recursive: true });
	// .yaml extension with JSON content: JSON is valid YAML, and Lima keys off the extension.
	await writeFile(templatePath(sb), template.yaml, "utf8");
}

/**
 * What `renderBase` leaves empty for a sandbox to fill in. Quoted or not, and
 * flow or block style, because this matches what Lima re-emitted rather than
 * what playpen wrote. Provision scripts share the same line as escaped strings,
 * so the count is checked below rather than trusting the first match.
 */
const NO_MOUNTS = /"?mounts"?\s*:\s*\[\s*\]/g;

/**
 * Read-only holds only because Lima passes `readonly=on` to QEMU's 9p share,
 * so the host refuses the write. Under virtiofs it would be the guest's own
 * mount flag, which its passwordless root can lift.
 */
function mountsFor(
	sb: Sandbox,
	masks: readonly string[],
	readOnly: readonly string[],
): string {
	// JSON is valid YAML in either style, and quotes the paths correctly.
	return `"mounts": ${JSON.stringify([
		projectShare(sb, masks.length > 0),
		{
			location: history.hostDir(sb.sandbox),
			mountPoint: history.GUEST_MOUNT_POINT,
			writable: true,
			"9p": { securityModel: history.SECURITY_MODEL },
		},
		...readOnly.map((location) => ({ location, writable: false })),
	])}`;
}

/**
 * A clone carries the base's instance config, which Lima has resolved: `base:`
 * consumed, the concrete `images:` list spliced in. Lima rejects a config that
 * still has `base:` and no `images:`, so playpen's own rendered template cannot
 * replace it -- only the empty `mounts` the base left behind is rewritten.
 *
 * Provisioning stays skipped: the guard markers are on the cloned disk and the
 * image hash has not changed.
 */
async function giveCloneItsMounts(
	sb: Sandbox,
	masks: readonly string[],
	readOnly: readonly string[],
): Promise<void> {
	await lima.rewriteConfig(
		sb.instance,
		NO_MOUNTS,
		mountsFor(sb, masks, readOnly),
		"empty `mounts` to fill in",
	);
}

/**
 * Where Lima shares the project from is the one thing a mask changes about a
 * sandbox's template, and Lima reads it from lima.yaml only at boot. So a
 * stopped sandbox has it moved there, keeping its disk. In any other state,
 * Broken included, a guest may still be up on the share it booted with, so the
 * file is left alone until a restart, which `checkMasksInView` asks for.
 * A failed move onto the view refuses the start, so a masked sandbox never
 * boots sharing the project directly. A failed move off it only warns: the
 * view is still shared, and serves the project with nothing masked.
 */
async function moveProjectShare(
	sb: Sandbox,
	instance: lima.Instance,
	masks: readonly string[],
): Promise<void> {
	const viewed = masks.length > 0;
	if ((await sharesView(sb)) === viewed || !lima.isStopped(instance)) return;
	const where = viewed ? "through its masking view" : "directly";
	try {
		await lima.rewriteConfig(
			sb.instance,
			entryPattern(projectShare(sb, !viewed)),
			JSON.stringify(projectShare(sb, viewed)),
			"project share to move",
		);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		if (!viewed) {
			console.error(
				`warning: could not share the project directly, so it stays shared through its masking view, with nothing masked: ${reason}`,
			);
			console.error(
				`  rebuild it to share the project directly: playpen remove --yes && playpen start`,
			);
			return;
		}
		throw new Error(
			`could not share the project ${where}, so the sandbox was not started: ${reason}\n` +
				`  rebuild it: playpen remove --yes && playpen start`,
		);
	}
	console.error(`the sandbox now shares the project ${where}`);
}

const GIB = 2 ** 30;

/**
 * Gives an existing sandbox the memory its project now names, without a
 * rebuild. Lima changes it only on a stopped VM, so a running one is told what
 * it takes.
 */
async function applyMemory(
	instance: lima.Instance,
	memory: number | undefined,
): Promise<void> {
	if (memory === undefined || instance.memory === memory * GIB) return;
	if (lima.isRunning(instance)) {
		console.error(
			`memory ${memory}GiB takes effect after: playpen stop && playpen start`,
		);
		return;
	}
	await lima.setMemory(instance.name, memory);
	console.error(`set the sandbox's memory to ${memory}GiB`);
}

/**
 * Applied on every start, because a bind mount does not survive a reboot and
 * the mask set can change without the sandbox being rebuilt.
 */
async function applyMasks(
	sb: Sandbox,
	masks: readonly string[],
): Promise<boolean> {
	if (masks.length === 0) return true;
	const result = await lima.runScript(sb.instance, maskScript(sb.cwd, masks), {
		root: true,
	});
	if (result.code !== 0) {
		console.error(`warning: could not apply masks (${result.stderr.trim()})`);
		return false;
	}
	return true;
}

/**
 * Runs after `moveProjectShare`, so a stopped sandbox has had its share moved
 * onto the view. One that still shares the project itself, with masks, is not
 * booted: the guest would read its masked paths. One already running keeps
 * going, since it keeps the share it booted with until it restarts, as does
 * one whose view masks other paths, since the view's masks are fixed while it
 * runs; both take the config at their next start.
 */
async function checkMasksInView(
	sb: Sandbox,
	instance: lima.Instance,
	masks: readonly string[],
): Promise<void> {
	const running = lima.isRunning(instance);
	if (masks.length > 0 && !(await sharesView(sb))) {
		if (!running) {
			throw new Error(
				"this sandbox shares the project directly, so its masked paths would be readable\n" +
					"  rebuild it: playpen remove --yes && playpen start",
			);
		}
		console.error(
			`warning: this sandbox shares the project directly, so the guest can read its masked paths`,
		);
		console.error(
			`  restart it to share them masked: playpen stop && playpen start`,
		);
		return;
	}
	if (!running) return;
	const view = await liveView(sb.sandbox);
	if (view === undefined || sameSet(view.masked, masks)) return;
	console.error(
		`\`masked\` changed; the running sandbox takes it after: playpen stop && playpen start`,
	);
}

/**
 * A start that attaches to a running VM keeps the view it booted with, so one
 * of another `FUSEVIEW_VERSION` runs on until the VM restarts. Never refuses:
 * the view still masks. A record from before versions were kept says nothing.
 */
async function checkViewVersion(sb: Sandbox): Promise<void> {
	const version = (await liveView(sb.sandbox))?.version;
	if (version === undefined || version === FUSEVIEW_VERSION) return;
	console.error(
		"warning: this sandbox runs an older masking view; `playpen stop && playpen start` to pick up the new one",
	);
}

/**
 * Lima boots an existing instance from its own stored lima.yaml, so edits to
 * the image definition or the project config do not reach it. Comparing
 * against the template written at creation catches both.
 */
async function changedTemplate(
	sb: Sandbox,
	current: Template,
): Promise<string | null> {
	let previous: string;
	try {
		previous = await readFile(templatePath(sb), "utf8");
	} catch {
		return null;
	}
	if (current.yaml === previous) return null;
	if (differsOnlyInShare(sb, current, previous)) return null;
	return `the image or ${CONFIG_FILE} changed since this sandbox was created.`;
}

function differsOnlyInShare(
	sb: Sandbox,
	current: Template,
	previous: string,
): boolean {
	return renderFor(sb, current.masks.length === 0).yaml === previous;
}

/**
 * Mounts are written into a clone once, when it is made, so a changed list
 * only reaches a new one. Compared as sets: the order is not something Lima
 * or the guest can tell apart.
 */
async function changedMounts(
	sb: Sandbox,
	current: Template,
): Promise<string | null> {
	const meta = await store.load(sb.sandbox);
	if (meta === null) return null;
	if (sameSet(meta.mounts ?? [], current.mounts)) return null;
	return `the read-only mounts changed since this sandbox was created.`;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	const left = new Set(a);
	const right = new Set(b);
	return (
		left.size === right.size && [...right].every((entry) => left.has(entry))
	);
}

/**
 * A rebaked base has the same image hash, so the rendered template is
 * identical and the comparison above cannot see it. Without this, `image build
 * --force` would leave every existing sandbox on the old packages with nothing
 * to say so.
 */
async function outdatedBase(sb: Sandbox): Promise<string | null> {
	const meta = await store.load(sb.sandbox);
	// Sandboxes created before bases existed have nothing to compare.
	if (!meta?.baseInstance) return null;
	const newest = await findBase();
	if (newest === null || newest === meta.baseInstance) return null;
	return `a newer base image exists: ${newest} (this one came from ${meta.baseInstance}).`;
}

/**
 * A sandbox made before the history mount keeps Claude history on its own
 * disk, so deleting the VM deletes it. Read from lima.yaml: nothing here boots
 * the VM to find out.
 */
async function historyOnVmDisk(sb: Sandbox): Promise<boolean> {
	const yaml = await lima.readConfig(sb.instance);
	return (
		yaml !== undefined &&
		!yaml.includes(JSON.stringify(history.hostDir(sb.sandbox)))
	);
}

/**
 * Whether Lima shares the masking view as the project, from the clone's
 * lima.yaml, where `moveProjectShare` keeps it. That, not the config, decides
 * whether a view runs.
 */
async function sharesView(sb: Sandbox): Promise<boolean> {
	const yaml = await lima.readConfig(sb.instance);
	return yaml !== undefined && sharesViewAsProject(yaml, sb.sandbox, sb.cwd);
}

const HISTORY_ON_VM_DISK = [
	"Its Claude transcripts and memory are on the VM's disk, from before the history mount, and go with it.",
	"To keep them, copy them into the project first:",
	"  playpen run -- sh -c 'tar -C ~ -cf claude-projects.tar .claude/projects'",
];

/** For the `remove` prompt: what deleting the VM does to Claude history. */
export async function historyNotice(sb: Sandbox): Promise<string[]> {
	if (await historyOnVmDisk(sb)) return HISTORY_ON_VM_DISK;
	return [
		`Claude transcripts and memory stay on the host, in ${history.hostDir(sb.sandbox)}.`,
	];
}

/**
 * Offered rather than done: a reclone is ~10s, but the guest disk goes with it
 * -- installed packages and masked directories. `start` is routine, so it asks.
 */
async function confirmRebuild(sb: Sandbox, reason: string): Promise<boolean> {
	console.error(reason);
	if (await historyOnVmDisk(sb))
		for (const line of HISTORY_ON_VM_DISK) console.error(`  ${line}`);
	const ok = await confirm(
		`  rebuild it now? ~10s, discards packages and masked dirs [y/N] `,
	);
	if (!ok)
		console.error(
			`  keeping it; rebuild later with: playpen remove --yes && playpen start`,
		);
	return ok;
}

export interface Running {
	created: boolean;
	/** False when a step failed, or when setup was skipped because masks were not applied. */
	setupOk: boolean;
	/** The project's steps, so `playpen setup` re-runs them without a second trust pass. */
	setup: string[];
}

/**
 * Starts the VM inside its network fence, so every connection out of the guest
 * arrives at the gatekeeper. Every start of a sandbox goes through `bringUp`;
 * the one VM started any other way is the base image while it is baked
 * (image/bake.ts), which has no project policy to apply and nothing running
 * in it but the build. Only a VM that `boots` here runs a new view; one
 * already up keeps the view it has, so it needs nothing prepared.
 */
async function startFenced(
	sb: Sandbox,
	template: Template,
	boots: boolean,
): Promise<void> {
	const { allow, mode, ports, secrets } = template.network;
	const viewed = await sharesView(sb);
	if (viewed && boots) await prepareView();
	await writeViewRequest(
		sb.sandbox,
		viewed || template.masks.length > 0
			? { project: sb.cwd, masked: template.masks }
			: undefined,
	);
	await fenced(sb, {
		// A port or a secret's host is a grant, so writing it once is enough.
		allow: [
			...BUILTIN_ALLOW,
			...allow,
			...ports.map(({ host }) => `localhost:${host}`),
			...secrets.flatMap(({ hosts }) => hosts),
		],
		mode,
		ports,
		secrets,
	});
	await warnWithoutEgress(sb);
	await warnUnboundPorts(sb);
}

function fenced(sb: Sandbox, policy: Policy): Promise<void> {
	return bringUp({
		sandbox: sb.sandbox,
		instance: sb.instance,
		policy,
		log: (text) => process.stderr.write(text),
	});
}

/**
 * The fence came up and the guest still cannot reach the gatekeeper, so the
 * sandbox has no network at all. Said here rather than left in helper.log,
 * which nobody reads when the command it belongs to succeeded.
 */
async function warnWithoutEgress(sb: Sandbox): Promise<void> {
	const helper = await liveHelper(sb.sandbox);
	if (helper === undefined || helper.egress) return;
	console.error(`warning: ${sb.sandbox} has no network`);
	for (const line of NO_EGRESS_ADVICE) console.error(`  ${line}`);
}

/**
 * Not a failed start: everything else about the sandbox works, and a client
 * pointed at that port in the guest reaches whatever holds it, not the host.
 */
async function warnUnboundPorts(sb: Sandbox): Promise<void> {
	const helper = await liveHelper(sb.sandbox);
	for (const { host, guest } of helper?.unboundPorts ?? []) {
		console.error(
			`warning: host port ${host} is not at the guest's localhost:${guest}; nothing could listen there`,
		);
		console.error(
			`  the guest already uses port ${guest}, or has no socat (rebuild the sandbox)`,
		);
		console.error(
			`  pick another guest port in \`network.ports\` if it is taken`,
		);
	}
}

export async function ensureRunning(sb: Sandbox): Promise<Running> {
	await refuseUnreadableRecords(sb);
	await readyForLima(sb);
	const found = await lima.get(sb.instance);
	const template = found ? await renderTemplate(sb) : undefined;
	// Read again: loading the config can wait on its trust prompt for as long as
	// the person takes, and a VM that stopped meanwhile is checked as stopped.
	// Once any earlier helper has settled, too: an interrupted start's helper
	// may be booting a VM that reads Stopped from a lima.yaml Lima has already
	// read, which `moveProjectShare` must not rewrite under it.
	if (found) await settledFenceStatus(sb.sandbox, sb.instance);
	const existing = found && (await lima.get(sb.instance));

	let rebuilding = false;
	if (existing && template) {
		const reason =
			(await changedTemplate(sb, template)) ??
			(await changedMounts(sb, template)) ??
			(await outdatedBase(sb));
		rebuilding = reason !== null && (await confirmRebuild(sb, reason));
		if (!rebuilding) {
			const fence = lima.isRunning(existing)
				? await fenceStatus(sb.sandbox, sb.instance)
				: "stopped";
			// Started by hand with limactl, so its egress is unfiltered. There is no
			// unfenced mode to attach to; the fix is a restart through playpen.
			if (fence === "unsealed") {
				throw new Error(
					`${sb.instance} is running outside its network fence.\n` +
						`  stop it and start it again: playpen stop --force && playpen start`,
				);
			}
			const lost = await lostView(sb, existing);
			const boots = lost || !lima.isRunning(existing);
			// Before the VM is touched, as for a new sandbox below, so a view that
			// cannot be built leaves the instance as it was. Only for a boot: a
			// start that attaches to a running VM runs nothing new.
			if (boots && template.masks.length > 0) await prepareView();
			// Before the share moves, which only moves for a stopped VM: one
			// running on a view that is gone is stopped here, and so moved too.
			const instance = lost ? await stopWithoutView(sb, existing) : existing;
			await moveProjectShare(sb, instance, template.masks);
			await checkMasksInView(sb, instance, template.masks);
			if (!boots) await checkViewVersion(sb);
			if (!lima.isRunning(instance)) await history.makeHostDir(sb.sandbox);
			await applyMemory(instance, template.memory);
			// In every other state, including a sandbox that is already up: a
			// stopped VM is started, one that survived its helper gets another
			// gatekeeper, and a running one has its policy rewritten, which is
			// what its helper reads to decide on -- so a list tightened since it
			// started takes effect without a restart.
			await startFenced(sb, template, boots);
			await applyMasks(sb, template.masks);
			await history.prepareGuest(sb.instance);
			await store.touch(sb.sandbox);
			return { created: false, setupOk: true, setup: template.setup };
		}
	}

	// Only checked when a sandbox is about to be built, and before the old one is
	// torn down: destroying a sandbox and then refusing to replace it is worse
	// than either outcome alone.
	const guard = await checkMount(sb.cwd);
	if (!guard.ok) throw new Error(guard.reason ?? `refusing to mount ${sb.cwd}`);
	if (guard.warning) console.error(`warning: ${guard.warning}`);

	const current = template ?? (await renderTemplate(sb));
	// Before the old sandbox goes, for the same reason: a view that cannot be
	// built, or a host that has none, would leave nothing to start.
	if (current.masks.length > 0) await prepareView();

	if (rebuilding) await destroy(sb);

	await writeTemplate(sb, current);

	const base = await ensureBase();
	if (base.built) console.error(`baked base image ${base.instance}`);

	// A clone that never came up is worse than no clone at all: `start` would find
	// it, see nothing stale, and try to start the broken instance forever.
	await lima.clone(base.instance, sb.instance);
	try {
		await history.makeHostDir(sb.sandbox);
		await giveCloneItsMounts(sb, current.masks, current.mounts);
		// After the mounts: `limactl edit` re-emits lima.yaml in its own layout.
		if (current.memory !== undefined) {
			await lima.setMemory(sb.instance, current.memory);
		}
		await startFenced(sb, current, true);
	} catch (err) {
		await lima
			.remove(sb.instance)
			.catch(() =>
				console.error(
					`warning: could not remove the failed clone ${sb.instance}`,
				),
			);
		throw err;
	}
	const masked = await applyMasks(sb, current.masks);
	await history.prepareGuest(sb.instance);

	// Recorded before setup, not after: setup can run for minutes, and an
	// instance that exists with no record is one `start` will neither finish nor
	// offer to rebuild.
	const now = new Date().toISOString();
	await store.save({
		name: sb.sandbox,
		cwd: sb.cwd,
		created: now,
		lastUsed: now,
		imageHash: current.hash,
		baseInstance: base.instance,
		mounts: current.mounts,
	});

	// Not on every start, so `run` and `shell` stay fast. A rebuild reaches here
	// too, which is the case that needs it most: the guest disk went with it.
	const setupOk = masked
		? await runSetup(sb, current.setup)
		: skipSetup(current.setup);
	return { created: true, setupOk, setup: current.setup };
}

/**
 * helper.json and view.json are what `start` decides by. Read as absent, an
 * unreadable one would have it start a second helper beside the live one, or
 * force stop a healthy VM as one whose view is gone.
 */
async function refuseUnreadableRecords(sb: Sandbox): Promise<void> {
	const unreadable = await unreadableRecords(sb);
	if (unreadable.length === 0) return;
	throw new Error(
		[
			...unreadable.map(({ message }) => message),
			"  this sandbox was started by a different playpen; run `playpen stop && playpen start`",
		].join("\n"),
	);
}

async function unreadableRecords(sb: Sandbox): Promise<UnreadableRecord[]> {
	const reads = await Promise.allSettled([
		liveHelper(sb.sandbox),
		liveView(sb.sandbox),
	]);
	return reads.flatMap((read) => {
		if (read.status === "fulfilled") return [];
		if (read.reason instanceof UnreadableRecord) return [read.reason];
		throw read.reason;
	});
}

/**
 * Before anything asks Lima about the sandbox, in `start`, `stop` and
 * `remove`: Lima cannot inspect an instance whose dead view is still at a
 * mount's location, and blocks on a hung one. The reason the VM stopped is
 * said once, whoever stopped it.
 */
async function readyForLima(sb: Sandbox): Promise<void> {
	await refuseWhileAnotherViewHangs(sb);
	await stopOnFailedView(sb);
	await sayWhyStopped(sb);
	await writeStopReason(sb.sandbox, undefined);
}

/** Says why the network helper stopped the VM, and whether it did. */
async function sayWhyStopped(sb: Sandbox): Promise<boolean> {
	const reason = await readStopReason(sb.sandbox);
	if (reason === undefined) return false;
	console.error(reason);
	return true;
}

/**
 * Lima's network reconcile, which `limactl start`, `stop`, `delete`, `clone`
 * and `edit` run, inspects every instance (Lima 2.2.0,
 * `reconcile.Reconcile`), so a hung view blocks them for every sandbox. One
 * whose helper runs is ended by it within the probe timeout; one left with no
 * helper is named here, rather than waited on for good.
 */
async function refuseWhileAnotherViewHangs(sb: Sandbox): Promise<void> {
	const others = (await store.all()).filter((meta) => meta.name !== sb.sandbox);
	const hung = (
		await Promise.all(
			others.map(async (meta) =>
				(await unwatchedViewFailure(meta.name))?.failure === "hung"
					? [meta]
					: [],
			),
		)
	).flat();
	if (hung.length === 0) return;
	throw new Error(
		hung
			.map(
				(meta) =>
					`the masking view of ${meta.name} stopped responding with no helper to stop it, and Lima waits on it for every sandbox\n` +
					`  stop it first: cd ${meta.cwd} && playpen stop`,
			)
			.join("\n"),
	);
}

/**
 * A view that exits or hangs while no helper watches leaves its mount at the
 * mountpoint, and Lima's inspect stats every mount's location: the VM then
 * does not read as running, and `limactl stop -f` reads no pids and kills
 * nothing, though qemu may still run. So this goes by qemu's pid. The reason
 * is left for `sayWhyStopped`, as the helper leaves it, and only while qemu
 * runs. A live helper does all of this itself.
 */
async function stopOnFailedView(sb: Sandbox): Promise<void> {
	const failed = await unwatchedViewFailure(sb.sandbox);
	if (failed === undefined) return;
	const running = await qemuRunning(sb.instance);
	if (running)
		await writeStopReason(sb.sandbox, VIEW_STOP_REASONS[failed.failure]);
	await abandonView(failed.view, failed.failure);
	if (running) await lima.stop(sb.instance, true);
}

/**
 * A view still mounted with no live helper to watch it, if it has failed.
 * Changes nothing, so `list` can say so too.
 */
export async function unwatchedViewFailure(
	sandbox: string,
): Promise<{ view: ViewControl; failure: ViewFailure } | undefined> {
	const view = await unwatchedView(sandbox);
	if (view === undefined) return undefined;
	const failure = await viewFailure(view);
	return failure === undefined ? undefined : { view, failure };
}

/**
 * A sandbox whose records this playpen cannot read may have a helper watching
 * or not, so its view is found without them and counts as unwatched: what is
 * done to a failed one, a helper does too, and either can do it first.
 */
async function unwatchedView(
	sandbox: string,
): Promise<ViewControl | undefined> {
	try {
		if ((await liveHelper(sandbox)) !== undefined) return undefined;
		return await mountedView(sandbox);
	} catch (err) {
		if (!(err instanceof UnreadableRecord)) throw err;
		return unrecordedView(sandbox);
	}
}

/**
 * One probe, given as long as the helper gives one. A view whose connection
 * is gone, or that does not answer in time, is hung while its process runs
 * and has exited once it does not, whenever in the probe it died.
 */
async function viewFailure(
	view: ViewControl,
): Promise<ViewFailure | undefined> {
	if (!(await view.alive())) return "exited";
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), VIEW_PROBE_TIMEOUT_MS);
	});
	const answered = view.probe().catch((err: unknown) => {
		console.error(`warning: could not probe the masking view: ${err}`);
		return true;
	});
	try {
		if (await Promise.race([answered, timedOut])) return undefined;
	} finally {
		clearTimeout(timer);
	}
	return (await view.alive()) ? "hung" : "exited";
}

/**
 * A running VM whose view is gone shares a dead mount, and qemu holds it, so
 * no new view can reach the guest: `stopWithoutView` stops it, and this start
 * boots it fresh. A live helper does this itself; this is a view that went
 * while no helper watched.
 */
async function lostView(
	sb: Sandbox,
	instance: lima.Instance,
): Promise<boolean> {
	if (!lima.isRunning(instance) || !(await sharesView(sb))) return false;
	return (await liveView(sb.sandbox)) === undefined;
}

/** A force stop, as the helper's is: the guest's share is gone already. */
async function stopWithoutView(
	sb: Sandbox,
	instance: lima.Instance,
): Promise<lima.Instance> {
	console.error(
		`the masking view ${sb.instance} was started with is gone; stopping it to start it fresh`,
	);
	await lima.stop(sb.instance, true);
	return { ...instance, status: "Stopped" };
}

/**
 * Masks failed, so the paths setup would write to are still the host's. Running
 * an install now would replace the host's contents with the guest's build of
 * them, which is the thing masking exists to prevent.
 */
function skipSetup(setup: readonly string[]): boolean {
	if (setup.length === 0) return true;
	console.error(`warning: skipping setup because masks were not applied`);
	console.error(`  it would install into the host directory. fix, then:`);
	console.error(`  playpen setup`);
	return false;
}

/**
 * Run `fn` with the sandbox up and a lease held, then stop it only if no other
 * session is still attached.
 *
 * Acquiring and releasing both happen under the lock, so a session arriving
 * while another is deciding to stop is either counted or starts the VM itself.
 * `fn` runs outside it -- it lasts as long as the agent does.
 */
export async function attached<T>(
	sb: Sandbox,
	stopAfter: boolean,
	fn: (running: Running) => Promise<T>,
): Promise<T> {
	// Captured outside the callback so a throw from `ensureRunning` -- a
	// mount-guard refusal, a failed clone -- still releases the lease rather than
	// leaving one behind for the next read to reap.
	let owner: leases.Owner | null = null;
	const running = await withLock(
		sb.sandbox,
		async () => {
			owner = await leases.acquire(sb.sandbox);
			return ensureRunning(sb);
		},
		{
			waiting: () =>
				console.error(
					`waiting for another playpen to release ${sb.sandbox}...`,
				),
		},
	).catch(async (err: unknown) => {
		await release(sb, owner, false);
		throw err;
	});

	try {
		return await fn(running);
	} finally {
		// The helper stopping the VM is what ended this session, and a graceful
		// stop racing its force stop waits minutes for an exit Lima never logs.
		const helperStopped = await sayWhyStopped(sb);
		await release(sb, owner, stopAfter && !helperStopped);
	}
}

/** Drop our lease, and stop the sandbox only if we held the last one. */
async function release(
	sb: Sandbox,
	owner: leases.Owner | null,
	stopAfter: boolean,
): Promise<void> {
	await withLock(sb.sandbox, async () => {
		if (owner) await leases.release(sb.sandbox, owner);
		if (!stopAfter) return;
		const others = await leases.live(sb.sandbox);
		if (others.length > 0) {
			console.error(
				`leaving ${sb.sandbox} running; ${others.length} other session${others.length === 1 ? "" : "s"} attached`,
			);
			return;
		}
		await stop(sb);
	});
}

export async function stop(sb: Sandbox): Promise<void> {
	const unreadable = await stoppingWithout(sb);
	await readyForLima(sb);
	const existing = await lima.get(sb.instance);
	if (existing && lima.isRunning(existing)) await lima.stop(sb.instance);
	await clearUnreadable(sb, unreadable);
}

export async function destroy(sb: Sandbox): Promise<void> {
	const unreadable = await stoppingWithout(sb);
	await readyForLima(sb);
	const existing = await lima.get(sb.instance);
	if (existing) {
		if (lima.isRunning(existing)) await lima.stop(sb.instance, true);
		await lima.remove(sb.instance);
	}
	await clearUnreadable(sb, unreadable);
	// Its helper stops it once the VM is gone; this covers a helper that was
	// killed first.
	await (await liveView(sb.sandbox))?.stop();
	await store.remove(sb.sandbox);
}

/** The records `stop` and `remove` go without, said before they begin. */
async function stoppingWithout(sb: Sandbox): Promise<UnreadableRecord[]> {
	const unreadable = await unreadableRecords(sb);
	for (const { message } of unreadable) {
		console.error(`warning: ${message}`);
		console.error(
			`  written by a different playpen; going without it, and clearing it once ${sb.sandbox} is stopped`,
		);
	}
	return unreadable;
}

/**
 * Once qemu is gone, what an unreadable record would have named is found from
 * /proc and mountinfo instead, and taken down, and the records go with it, so
 * the next start begins clean.
 */
async function clearUnreadable(
	sb: Sandbox,
	unreadable: readonly UnreadableRecord[],
): Promise<void> {
	if (unreadable.length === 0) return;
	if (await qemuRunning(sb.instance))
		throw new Error(
			`${sb.instance} still runs, so its unreadable records are kept`,
		);
	await clearFence(sb.sandbox, sb.instance);
	await (await unrecordedView(sb.sandbox))?.stop();
	await writeViewRecord(sb.sandbox, undefined);
}
