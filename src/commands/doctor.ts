import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { defineCommand } from "citty";
import { limaHome } from "../config.ts";
import { exists } from "../fs.ts";
import * as lima from "../lima/client.ts";
import { isPlaypenInstance } from "../session/identity.ts";
import { capture, which } from "../sh.ts";
import {
	fuseviewName,
	fuseviewPath,
	releaseUnavailable,
} from "../share/build.ts";
import { FUSE_CONNECTIONS } from "../share/fuseview.ts";
import { mountAt } from "../share/mountinfo.ts";

type Status = "ok" | "warn" | "fail";

interface Check {
	status: Status;
	label: string;
	detail: string;
}

const MARKS: Record<Status, string> = { ok: "✓", warn: "!", fail: "✗" };

function checkNode(): Check {
	const stripping = (process.features as { typescript?: unknown }).typescript;
	return stripping
		? {
				status: "ok",
				label: "node",
				detail: `${process.version} runs .ts directly`,
			}
		: {
				status: "fail",
				label: "node",
				detail: `${process.version} cannot run .ts; need >=23.6 built with TypeScript support`,
			};
}

async function checkLimactl(): Promise<Check> {
	const path = await which("limactl");
	if (!path) {
		return {
			status: "fail",
			label: "limactl",
			detail: "not on PATH — install Lima",
		};
	}
	const { code, stdout } = await capture("limactl", ["--version"]);
	const version =
		code === 0 ? stdout.trim().replace(/^limactl version\s*/, "") : "unknown";
	return { status: "ok", label: "limactl", detail: `${version} at ${path}` };
}

/**
 * qcow2 on a copy-on-write filesystem is CoW-on-CoW, and VM disk IO suffers
 * for it. btrfs can opt out per directory with chattr +C, but only for files
 * created afterward, so this warns rather than fixing anything.
 */
async function checkLimaHomeFs(): Promise<Check> {
	const home = limaHome();
	const { code, stdout } = await capture("findmnt", [
		"-no",
		"FSTYPE",
		"--target",
		home,
	]);
	if (code !== 0) {
		return {
			status: "warn",
			label: "lima home",
			detail: `${home} (filesystem unknown)`,
		};
	}

	const fstype = stdout.trim();
	if (fstype !== "btrfs") {
		return { status: "ok", label: "lima home", detail: `${home} on ${fstype}` };
	}

	const attrs = await capture("lsattr", ["-d", home]);
	const nodatacow =
		attrs.code === 0 && (attrs.stdout.split(/\s+/)[0] ?? "").includes("C");
	return nodatacow
		? {
				status: "ok",
				label: "lima home",
				detail: `${home} on btrfs with nodatacow (C)`,
			}
		: {
				status: "warn",
				label: "lima home",
				detail:
					`${home} on btrfs without nodatacow — qcow2 images will suffer CoW-on-CoW. ` +
					`Consider: chattr +C on a fresh ${home}`,
			};
}

/**
 * On PATH is not enough: a distro can switch unprivileged user namespaces off
 * (`kernel.unprivileged_userns_clone`, or an AppArmor profile on newer Ubuntu),
 * and then bwrap is present but cannot make the fence. The probe is what a
 * sandbox start does, minus the VM.
 */
async function checkBwrap(): Promise<Check> {
	const path = await which("bwrap");
	if (!path) {
		return {
			status: "fail",
			label: "bwrap",
			detail: "not on PATH — install bubblewrap",
		};
	}
	const { code, stderr } = await capture("bwrap", [
		"--unshare-net",
		"--dev-bind",
		"/",
		"/",
		"--",
		"/bin/true",
	]);
	if (code !== 0) {
		return {
			status: "fail",
			label: "bwrap",
			detail: `cannot make a network namespace: ${stderr.trim() || `exited ${code}`}`,
		};
	}
	return { status: "ok", label: "bwrap", detail: `at ${path}` };
}

async function checkSocat(): Promise<Check> {
	const path = await which("socat");
	return path
		? { status: "ok", label: "socat", detail: `at ${path}` }
		: {
				status: "fail",
				label: "socat",
				detail:
					"not on PATH — install socat (brew install socat on a Homebrew host)",
			};
}

/**
 * macOS has no view yet, so a masked project refuses to start there whatever
 * is installed.
 */
async function checkMasking(): Promise<Check[]> {
	if (process.platform === "darwin") {
		return [
			{
				status: "warn",
				label: "masked",
				detail:
					"not supported on macOS yet; a project with `masked` will not start",
			},
		];
	}
	return [
		await checkFuseview(),
		await checkDevFuse(),
		await checkFusermount(),
		await checkFusectl(),
	];
}

/** The first Go that fetches the toolchain a `go.mod` names when its own is older. */
const MIN_GO_MINOR = 21;

const FOR_MASKED = "only a project with `masked` needs it";

/**
 * Which `fuseview` a masked start will use, in the order it looks: the one in
 * the data directory, the release for this version, a build with the `go` on
 * PATH. Warnings, not failures: a project with no `masked` entries never needs
 * one.
 */
async function checkFuseview(): Promise<Check> {
	const name = fuseviewName();
	const path = fuseviewPath(name);
	if (await exists(path)) {
		return { status: "ok", label: "fuseview", detail: `at ${path}` };
	}
	const unavailable = await releaseUnavailable(name);
	if (unavailable === undefined) {
		return {
			status: "ok",
			label: "fuseview",
			detail: `downloads the ${name} release on first use`,
		};
	}
	return checkGo(unavailable);
}

async function checkGo(unavailable: string): Promise<Check> {
	const path = await which("go");
	if (!path) {
		return {
			status: "warn",
			label: "fuseview",
			detail: `${unavailable}, and no \`go\` on PATH to build it; install Go 1.${MIN_GO_MINOR} or newer (${FOR_MASKED})`,
		};
	}
	// The installed Go, not one that a go.mod in the current directory would
	// switch to and download.
	const { code, stdout } = await capture("go", ["env", "GOVERSION"], {
		env: { ...process.env, GOTOOLCHAIN: "local" },
	});
	const version = stdout.trim();
	const minor = /^go1\.(\d+)/.exec(version)?.[1];
	if (code !== 0 || minor === undefined || Number(minor) < MIN_GO_MINOR) {
		return {
			status: "warn",
			label: "fuseview",
			detail: `${unavailable}, and ${version || "unknown version"} at ${path} cannot build it; need Go 1.${MIN_GO_MINOR} or newer (${FOR_MASKED})`,
		};
	}
	return {
		status: "ok",
		label: "fuseview",
		detail: `${unavailable}; builds from filter/ on first use, with ${version} at ${path}`,
	};
}

async function checkDevFuse(): Promise<Check> {
	try {
		await access("/dev/fuse", constants.R_OK | constants.W_OK);
		return {
			status: "ok",
			label: "/dev/fuse",
			detail: "readable and writable",
		};
	} catch {
		return {
			status: "warn",
			label: "/dev/fuse",
			detail: `missing, or this user cannot open it (${FOR_MASKED})`,
		};
	}
}

async function checkFusermount(): Promise<Check> {
	const path = await which("fusermount3");
	return path
		? { status: "ok", label: "fusermount3", detail: `at ${path}` }
		: {
				status: "warn",
				label: "fusermount3",
				detail: `not on PATH; install fuse3 (${FOR_MASKED})`,
			};
}

/**
 * Where a hung masking view's connection is aborted. Without it, killing the
 * view is all that frees what waits on it.
 */
async function checkFusectl(): Promise<Check> {
	const mounted = await mountAt(FUSE_CONNECTIONS).catch(() => undefined);
	return mounted
		? { status: "ok", label: "fusectl", detail: `at ${FUSE_CONNECTIONS}` }
		: {
				status: "warn",
				label: "fusectl",
				detail: `not mounted at ${FUSE_CONNECTIONS}, so a hung view can only be killed, not aborted (${FOR_MASKED})`,
			};
}

async function checkInstances(): Promise<Check> {
	let names: string[];
	try {
		names = (await lima.list()).map((i) => i.name);
	} catch {
		return {
			status: "warn",
			label: "instances",
			detail: "could not list instances",
		};
	}
	const ours = names.filter(isPlaypenInstance);
	return {
		status: "ok",
		label: "instances",
		detail:
			ours.length === 0
				? `no playpen instances (${names.length} other Lima instance(s) untouched)`
				: `${ours.length} playpen instance(s): ${ours.join(", ")}`,
	};
}

export default defineCommand({
	meta: {
		name: "doctor",
		description: "Check that the host can run playpen sandboxes",
	},
	async run() {
		const checks: Check[] = [
			checkNode(),
			await checkLimactl(),
			await checkLimaHomeFs(),
			await checkBwrap(),
			await checkSocat(),
			...(await checkMasking()),
			await checkInstances(),
		];

		const width = Math.max(...checks.map((c) => c.label.length));
		for (const c of checks) {
			console.log(`${MARKS[c.status]} ${c.label.padEnd(width)}  ${c.detail}`);
		}
		if (checks.some((c) => c.status === "fail")) process.exitCode = 1;
	},
});
