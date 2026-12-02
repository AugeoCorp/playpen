import { createHash } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { shareDir } from "../config.ts";
import { exists } from "../fs.ts";
import { attach } from "../sh.ts";

/** The Go module the view is built from, in this checkout of playpen. */
const FILTER_DIR = fileURLToPath(new URL("../../filter", import.meta.url));

/** A built binary's name; the hash is of the source it was built from. */
const BUILT = /^fuseview-[0-9a-f]+$/;

/**
 * Where `.github/workflows/fuseview.yml` publishes each build, as a release
 * tagged with the binary's name.
 */
const RELEASES = "https://github.com/AugeoCorp/playpen/releases/download";

/** The only platform the workflow builds for. */
const RELEASE_ASSET = "fuseview-linux-amd64";

const CHECKSUMS = "SHA256SUMS";

/**
 * The `fuseview` for this checkout's `filter/`: the one already in the data
 * directory, else the release CI published for the same source, else one built
 * with the `go` on PATH. Go 1.21 and newer fetch the toolchain `filter/go.mod`
 * names when theirs is older. Progress goes to this process's stderr, which
 * for the network helper is helper.log, streamed to `playpen start`.
 */
export async function fuseviewBinary(): Promise<string> {
	const name = await fuseviewName();
	const binary = fuseviewPath(name);
	if (await exists(binary)) return binary;

	await mkdir(binDir(), { recursive: true });
	// Renamed into place, so a download or build that fails or is killed never
	// leaves a binary that the next start would take as ready.
	const temp = `${binary}.${process.pid}.tmp`;
	try {
		if (!(await download(name, temp))) await build(temp);
	} catch (err) {
		await unlink(temp).catch(() => {});
		throw err;
	}
	await rename(temp, binary);
	await removeOlderBuilds(name);
	return binary;
}

/**
 * `fuseview-<hash of filter/>`: the binary's file name, and the tag of its
 * release. The release workflow runs this to name what it publishes.
 */
export async function fuseviewName(): Promise<string> {
	return `fuseview-${await sourceHash(FILTER_DIR)}`;
}

export function fuseviewPath(name: string): string {
	return join(binDir(), name);
}

/**
 * Whether a release can be downloaded for `name` on this host. Rejects, saying
 * why, when GitHub cannot be reached.
 */
export async function hasRelease(name: string): Promise<boolean> {
	if (!onReleasePlatform()) return false;
	return (await get(`${RELEASES}/${name}/${CHECKSUMS}`)) !== undefined;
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

function binDir(): string {
	return join(shareDir(), "bin");
}

function onReleasePlatform(): boolean {
	return process.platform === "linux" && process.arch === "x64";
}

/**
 * Writes the release's binary to `temp` once its checksum matches the release's
 * `SHA256SUMS`. False when there is no release for this host to download.
 */
async function download(name: string, temp: string): Promise<boolean> {
	if (!onReleasePlatform()) return false;
	const release = `${RELEASES}/${name}`;
	const sums = await get(`${release}/${CHECKSUMS}`);
	if (sums === undefined) return false;

	const expected = checksumFor(RELEASE_ASSET, sums.toString("utf8"));
	if (expected === undefined) {
		throw new Error(`${release}/${CHECKSUMS} lists no ${RELEASE_ASSET}`);
	}
	console.error(`downloading the masking view from ${release}`);
	const url = `${release}/${RELEASE_ASSET}`;
	const binary = await get(url);
	if (binary === undefined) {
		throw new Error(`cannot download ${url}: not found`);
	}
	const actual = createHash("sha256").update(binary).digest("hex");
	if (actual !== expected) {
		throw new Error(
			`refusing ${url}: its SHA-256 is ${actual}, but ${CHECKSUMS} says ${expected}`,
		);
	}
	await writeFile(temp, binary, { mode: 0o755 });
	return true;
}

/** The body, or undefined for a 404; anything else is an error naming the URL. */
async function get(url: string): Promise<Buffer | undefined> {
	let response: Response;
	try {
		response = await fetch(url);
	} catch (err) {
		// fetch rejects with a bare "fetch failed"; the cause says what did.
		const reason = err instanceof Error ? (err.cause ?? err.message) : err;
		throw new Error(`cannot download ${url}: ${reason}`);
	}
	if (response.status === 404) return undefined;
	if (!response.ok) {
		throw new Error(`cannot download ${url}: HTTP ${response.status}`);
	}
	return Buffer.from(await response.arrayBuffer());
}

/** The hash `sha256sum` printed for `file`, if it is a well-formed one. */
function checksumFor(file: string, sums: string): string | undefined {
	return sums
		.split("\n")
		.map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line))
		.find((match) => match?.[2] === file)?.[1];
}

async function build(temp: string): Promise<void> {
	console.error(`building the masking view from ${FILTER_DIR}`);
	const code = await attach(
		"go",
		["build", "-trimpath", "-o", temp, "./cmd/fuseview"],
		{ cwd: FILTER_DIR },
	).catch(() => {
		throw new Error(
			"cannot build the masking view: masked projects need the fuseview release for this source, published for linux/amd64, or `go` 1.21 or newer on PATH",
		);
	});
	if (code !== 0) {
		throw new Error(`cannot build the masking view: go build exited ${code}`);
	}
}

/**
 * A view still running from an older binary keeps running: unlinking a file
 * does not touch a process that has it open. Temporary files are left alone,
 * since another start may be building into one.
 */
async function removeOlderBuilds(current: string): Promise<void> {
	const dir = binDir();
	const names = await readdir(dir);
	await Promise.all(
		names
			.filter((name) => BUILT.test(name) && name !== current)
			.map((name) => unlink(join(dir, name)).catch(() => {})),
	);
}
