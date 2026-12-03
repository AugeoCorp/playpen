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
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { shareDir } from "../config.ts";
import { exists, writeAtomic } from "../fs.ts";
import { attach } from "../sh.ts";

/** The Go module the view is built from, in this checkout of playpen. */
const FILTER_DIR = fileURLToPath(new URL("../../filter", import.meta.url));

/**
 * The one recipe for `fuseview`, a local build's and the release workflow's.
 * The same source and Go give the same bytes: static, with no build paths and
 * no VCS stamp, which also asks git about the checkout and fails when it
 * belongs to another user. Only `filter/`'s own module, as `go.sum` pins it: a
 * `go.work` above the checkout, or a `GOFLAGS` the user set, would otherwise
 * change what is built. It is part of the binary's name, so a change to it
 * reaches every host's cache and a new release.
 */
export const FUSEVIEW_RECIPE: Recipe = {
	flags: ["-trimpath", "-buildvcs=false", "-ldflags=-s -w"],
	target: "./cmd/fuseview",
	env: { GOWORK: "off", GOFLAGS: "-mod=readonly", CGO_ENABLED: "0" },
};

export interface Recipe {
	flags: readonly string[];
	target: string;
	env: Readonly<Record<string, string>>;
}

/** A built binary's name; the hash is of its source and recipe. */
const BUILT_BINARY = /^fuseview-[0-9a-f]+$/;

/**
 * Where `.github/workflows/fuseview.yml` publishes each build, as a release
 * tagged with the binary's name.
 */
const RELEASES = "https://github.com/AugeoCorp/playpen/releases/download";

/**
 * A build no start has used for this long goes when another is built. Not
 * sooner: two checkouts of playpen with different `filter/` sources each keep
 * their own, and one must not delete the other's between its start and its
 * helper.
 */
const UNUSED_BUILD_MS = 30 * 24 * 60 * 60 * 1000;

const RELEASED_PLATFORM = {
	platform: "linux",
	arch: "x64",
	asset: "fuseview-linux-amd64",
} as const;

const CHECKSUMS = "SHA256SUMS";

/**
 * How long one request to GitHub may take, body included, before the view is
 * built instead: a connection that accepts and never answers would otherwise
 * hold the start for Node's five-minute defaults.
 */
const RELEASE_TIMEOUT_MS = 30_000;

/**
 * A release that could not be had: none for this host, none for this source,
 * or GitHub not answering. The view is built instead. Anything that casts
 * doubt on a release's bytes is a plain `Error`, and stops the start.
 */
class Unavailable extends Error {
	readonly notFound: boolean;

	constructor(message: string, notFound = false) {
		super(message);
		this.name = "Unavailable";
		this.notFound = notFound;
	}
}

/**
 * Gets `fuseview` for this checkout's `filter/` on first use and again after
 * any change to the source: the release CI published for the same source, else
 * one built with the `go` on PATH. Go 1.21 and newer fetch the toolchain
 * `filter/go.mod` names when theirs is older. Progress goes to this process's
 * stderr.
 */
export async function buildFuseview(): Promise<void> {
	const name = await fuseviewName();
	const binary = fuseviewPath(name);
	if (await exists(binary)) {
		// Marks it used, so a build for other source leaves it in place.
		const now = new Date();
		await utimes(binary, now, now);
		return;
	}

	await mkdir(binDir(), { recursive: true });
	try {
		await download(name, binary);
	} catch (err) {
		if (!(err instanceof Unavailable)) throw err;
		console.error(`${err.message}; building the masking view instead`);
		await build(binary, err.message);
	}
	await removeUnusedBuilds(binDir());
}

/** The `fuseview` that `buildFuseview` got for this checkout's source. */
export async function fuseviewBinary(): Promise<string> {
	const binary = fuseviewPath(await fuseviewName());
	if (!(await exists(binary)))
		throw new Error(
			`the masking view is not built from this checkout's source; playpen start builds it`,
		);
	return binary;
}

/**
 * `fuseview-<hash of filter/ and the recipe>`: the binary's file name, and the
 * tag of its release. The release workflow runs this to name what it publishes.
 */
export async function fuseviewName(): Promise<string> {
	return `fuseview-${await buildHash(FILTER_DIR, FUSEVIEW_RECIPE)}`;
}

export function fuseviewPath(name: string): string {
	return join(binDir(), name);
}

/** Why `name` has no release to download on this host, or undefined if it has. */
export async function releaseUnavailable(
	name: string,
): Promise<string | undefined> {
	try {
		await getChecksums(releaseUrl(name));
		return undefined;
	} catch (err) {
		if (err instanceof Unavailable) return err.message;
		throw err;
	}
}

/**
 * Builds `FUSEVIEW_RECIPE` into `output`: a local build, and the release
 * workflow's, which runs this. Resolves with go's exit code.
 */
export function compileFuseview(output: string): Promise<number> {
	const { flags, target, env } = FUSEVIEW_RECIPE;
	return attach("go", ["build", ...flags, "-o", output, target], {
		cwd: FILTER_DIR,
		env: { ...process.env, ...env },
	});
}

/**
 * `recipe`, and the Go build's inputs under `dir` by path and contents: every
 * `.go` file, `go.mod` and `go.sum`. Anything else, a stray binary or an
 * editor's file, leaves it alone, so a checkout with one still finds the
 * release CI named with this hash.
 */
export async function buildHash(dir: string, recipe: Recipe): Promise<string> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true });
	const files = entries
		.filter((entry) => entry.isFile() && isBuildInput(entry.name))
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
	const sources = await Promise.all(
		files.map(async (file) => ({
			file,
			content: await readFile(join(dir, file)),
		})),
	);
	const hash = createHash("sha256").update(`${JSON.stringify(recipe)}\0`);
	sources.forEach(({ file, content }) => {
		hash.update(`${file}\0${content.length}\0`).update(content);
	});
	return hash.digest("hex").slice(0, 16);
}

function isBuildInput(name: string): boolean {
	return name.endsWith(".go") || name === "go.mod" || name === "go.sum";
}

function binDir(): string {
	return join(shareDir(), "bin");
}

function releaseUrl(name: string): string {
	const { platform, arch } = process;
	if (
		platform !== RELEASED_PLATFORM.platform ||
		arch !== RELEASED_PLATFORM.arch
	) {
		throw new Unavailable(
			`no fuseview release is published for ${platform}/${arch}`,
		);
	}
	return `${RELEASES}/${name}`;
}

/**
 * Writes the release's binary to `binary` once its checksum matches the
 * release's `SHA256SUMS`.
 */
async function download(name: string, binary: string): Promise<void> {
	const release = releaseUrl(name);
	const sums = await getChecksums(release);
	const expected = checksumFor(RELEASED_PLATFORM.asset, sums.toString("utf8"));
	if (expected === undefined) {
		throw new Error(
			`${release}/${CHECKSUMS} lists no ${RELEASED_PLATFORM.asset}`,
		);
	}
	const url = `${release}/${RELEASED_PLATFORM.asset}`;
	const content = await get(url).catch((err: unknown) => {
		if (err instanceof Unavailable && err.notFound) {
			throw new Error(
				`${CHECKSUMS} lists ${RELEASED_PLATFORM.asset}, but ${err.message}`,
			);
		}
		throw err;
	});
	const actual = createHash("sha256").update(content).digest("hex");
	if (actual !== expected) {
		throw new Error(
			`refusing ${url}: its SHA-256 is ${actual}, but ${CHECKSUMS} says ${expected}`,
		);
	}
	await writeAtomic(binary, content, 0o755);
}

/** The first request to GitHub, so it says what it waits on. */
function getChecksums(release: string): Promise<Buffer> {
	console.error(`fetching the masking view from ${release}`);
	return get(`${release}/${CHECKSUMS}`);
}

/**
 * The body; any failure to get one, a timeout included, is `Unavailable`,
 * naming the URL.
 */
async function get(url: string): Promise<Buffer> {
	const signal = AbortSignal.timeout(RELEASE_TIMEOUT_MS);
	const response = await fetch(url, { signal }).catch((err: unknown) => {
		throw unavailable(`cannot reach ${url}`, err);
	});
	if (!response.ok) {
		throw new Unavailable(
			`${url} answered HTTP ${response.status}`,
			response.status === 404,
		);
	}
	const body = await response.arrayBuffer().catch((err: unknown) => {
		throw unavailable(`cannot read ${url}`, err);
	});
	return Buffer.from(body);
}

function unavailable(failed: string, err: unknown): Unavailable {
	if (err instanceof DOMException && err.name === "TimeoutError") {
		return new Unavailable(
			`${failed}: timed out after ${RELEASE_TIMEOUT_MS / 1000} s`,
		);
	}
	// fetch rejects with a bare "fetch failed"; the cause says what did.
	const reason = err instanceof Error ? (err.cause ?? err.message) : err;
	return new Unavailable(`${failed}: ${reason}`);
}

/** The hash `sha256sum` printed for `file`, if it is a well-formed one. */
function checksumFor(file: string, sums: string): string | undefined {
	return sums
		.split("\n")
		.map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line))
		.find((match) => match?.[2] === file)?.[1];
}

/**
 * Renamed into place, so a build that fails or is killed never leaves a binary
 * that the next start would take as built.
 */
async function build(binary: string, unavailable: string): Promise<void> {
	console.error(`building the masking view from ${FILTER_DIR}`);
	const temp = `${binary}.${process.pid}.tmp`;
	const code = await compileFuseview(temp).catch((err: unknown) => {
		throw new Error(
			`cannot get the masking view: ${unavailable}, and \`go\` cannot run (${err instanceof Error ? err.message : err}). Masked projects need the fuseview release, published for linux/amd64, or Go 1.21 or newer on PATH`,
		);
	});
	if (code !== 0) {
		await unlink(temp).catch(() => {});
		throw new Error(`cannot build the masking view: go build exited ${code}`);
	}
	await rename(temp, binary);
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
