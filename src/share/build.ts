import { mkdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shareDir } from "../config.ts";
import { exists } from "../fs.ts";
import { attach } from "../sh.ts";

/** The Go module the view is built from, in this checkout of playpen. */
const FILTER_DIR = fileURLToPath(new URL("../../filter", import.meta.url));

/**
 * The `fuseview` this playpen expects. Bump it with any change to `filter/` or
 * `FUSEVIEW_RECIPE`: hosts keep the binary they have for a version. Verify
 * fails a change to `filter/` that leaves it alone.
 */
export const FUSEVIEW_VERSION = 1;

/**
 * How `fuseview` is built. The same source and Go give the same bytes: static, with no build paths and
 * no VCS stamp, which also asks git about the checkout and fails when it
 * belongs to another user. Only `filter/`'s own module, as `go.sum` pins it: a
 * `go.work` above the checkout, or a `GOFLAGS` the user set, would otherwise
 * change what is built.
 */
const FUSEVIEW_RECIPE: Recipe = {
	flags: ["-trimpath", "-buildvcs=false", "-ldflags=-s -w"],
	target: "./cmd/fuseview",
	env: { GOWORK: "off", GOFLAGS: "-mod=readonly", CGO_ENABLED: "0" },
};

interface Recipe {
	flags: readonly string[];
	target: string;
	env: Readonly<Record<string, string>>;
}

/**
 * Builds `fuseview` at `FUSEVIEW_VERSION` when this host has none, from this
 * checkout's `filter/` with the `go` on PATH. Go 1.21 and newer fetch the
 * toolchain `filter/go.mod` names when theirs is older. The build's own output
 * goes to this process's stderr.
 */
export async function buildFuseview(): Promise<void> {
	const name = fuseviewName();
	const binary = fuseviewPath(name);
	if (await exists(binary)) return;

	await mkdir(binDir(), { recursive: true });
	await build(binary);
}

/** The `fuseview` that `buildFuseview` got for `FUSEVIEW_VERSION`. */
export async function fuseviewBinary(): Promise<string> {
	const name = fuseviewName();
	const binary = fuseviewPath(name);
	if (!(await exists(binary)))
		throw new Error(
			`the masking view ${name} is not on this host; playpen start gets it`,
		);
	return binary;
}

export function fuseviewName(): string {
	return `fuseview-v${FUSEVIEW_VERSION}`;
}

export function fuseviewPath(name: string): string {
	return join(binDir(), name);
}

/** Builds `FUSEVIEW_RECIPE` into `output`. Resolves with go's exit code. */
function compileFuseview(output: string): Promise<number> {
	const { flags, target, env } = FUSEVIEW_RECIPE;
	return attach("go", ["build", ...flags, "-o", output, target], {
		cwd: FILTER_DIR,
		env: { ...process.env, ...env },
	});
}

function binDir(): string {
	return join(shareDir(), "bin");
}

/**
 * Renamed into place, so a build that fails or is killed never leaves a binary
 * that the next start would take as built.
 */
async function build(binary: string): Promise<void> {
	console.error(`building the masking view from ${FILTER_DIR}`);
	const temp = `${binary}.${process.pid}.tmp`;
	const code = await compileFuseview(temp).catch((err: unknown) => {
		throw new Error(
			`cannot build the masking view: ${err}; it needs \`go\` 1.21 or newer on PATH`,
		);
	});
	if (code !== 0) {
		await unlink(temp).catch(() => {});
		throw new Error(`cannot build the masking view: go build exited ${code}`);
	}
	await rename(temp, binary);
}
