import { createHash } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	stat,
	unlink,
	utimes,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { shareDir } from "../config.ts";
import { exists } from "../fs.ts";
import { attach } from "../sh.ts";

/** The Go module the view is built from, in this checkout of playpen. */
const FILTER_DIR = fileURLToPath(new URL("../../filter", import.meta.url));

/**
 * Only `filter/`'s own module, as `go.sum` pins it: a `go.work` above the
 * checkout, or a `GOFLAGS` the user set, would otherwise change what is built.
 */
const MODULE_ONLY = { GOWORK: "off", GOFLAGS: "-mod=readonly" };

/** A built binary's name; the hash is of the source it was built from. */
const BUILT_BINARY = /^fuseview-[0-9a-f]+$/;

/**
 * A build no start has used for this long goes when another is built. Not
 * sooner: two checkouts of playpen with different `filter/` sources each keep
 * their own, and one must not delete the other's between its start and its
 * helper.
 */
const UNUSED_BUILD_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Builds `fuseview` from this checkout's `filter/` on first use and again after
 * any change to the source, with the `go` on PATH: Go 1.21 and newer fetch the
 * toolchain `filter/go.mod` names when theirs is older. The build's own output
 * goes to this process's stderr.
 */
export async function buildFuseview(): Promise<void> {
	const binary = await binaryPath();
	if (await exists(binary)) {
		// Marks it used, so a build for other source leaves it in place.
		const now = new Date();
		await utimes(binary, now, now);
		return;
	}

	console.error(`building the masking view from ${FILTER_DIR}`);
	const dir = dirname(binary);
	await mkdir(dir, { recursive: true });
	// Renamed into place, so a build that fails or is killed never leaves a
	// binary that the next start would take as built.
	const temp = `${binary}.${process.pid}.tmp`;
	// No VCS stamp: it asks git about the checkout, which fails when the
	// checkout is not a repository or belongs to another user, and the binary
	// is already named by its source.
	const code = await attach(
		"go",
		["build", "-trimpath", "-buildvcs=false", "-o", temp, "./cmd/fuseview"],
		{ cwd: FILTER_DIR, env: { ...process.env, ...MODULE_ONLY } },
	).catch((err: unknown) => {
		throw new Error(
			`cannot build the masking view: ${err}; it needs \`go\` 1.21 or newer on PATH`,
		);
	});
	if (code !== 0) {
		await unlink(temp).catch(() => {});
		throw new Error(`cannot build the masking view: go build exited ${code}`);
	}
	await rename(temp, binary);
	await removeUnusedBuilds(dir);
}

/** The `fuseview` that `buildFuseview` built from this checkout's source. */
export async function fuseviewBinary(): Promise<string> {
	const binary = await binaryPath();
	if (!(await exists(binary)))
		throw new Error(
			`the masking view is not built from this checkout's source; playpen start builds it`,
		);
	return binary;
}

/** Named by the hash of the source it is built from. */
async function binaryPath(): Promise<string> {
	return join(shareDir(), "bin", `fuseview-${await sourceHash(FILTER_DIR)}`);
}

/**
 * Every file under `dir`, by path and contents, so any change to the source,
 * `go.mod` and `go.sum` included, names a new binary.
 */
export async function sourceHash(dir: string): Promise<string> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true });
	const files = entries
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
	const sources = await Promise.all(
		files.map(async (file) => ({
			file,
			content: await readFile(join(dir, file)),
		})),
	);
	const hash = createHash("sha256");
	sources.forEach(({ file, content }) => {
		hash.update(`${file}\0${content.length}\0`).update(content);
	});
	return hash.digest("hex").slice(0, 16);
}

/**
 * A view still running from a removed binary keeps running: unlinking a file
 * does not touch a process that has it open. Temporary files are left alone,
 * since another start may be building into one.
 */
async function removeUnusedBuilds(dir: string): Promise<void> {
	const names = await readdir(dir);
	const unusedSince = Date.now() - UNUSED_BUILD_MS;
	await Promise.all(
		names
			.filter((name) => BUILT_BINARY.test(name))
			.map(async (name) => {
				const path = join(dir, name);
				// Gone already, or another start's to remove.
				const unused = await stat(path).then(
					({ mtimeMs }) => mtimeMs < unusedSince,
					() => false,
				);
				if (unused) await unlink(path).catch(() => {});
			}),
	);
}
