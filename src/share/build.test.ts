import assert from "node:assert/strict";
import { constants } from "node:fs";
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
	buildFuseview,
	buildHash,
	FUSEVIEW_RECIPE,
	fuseviewBinary,
	fuseviewName,
	releaseUnavailable,
} from "./build.ts";

const FILTER = new URL("../../filter", import.meta.url).pathname;

/**
 * Files besides `.go`, `go.mod` and `go.sum` that `go build` reads, by
 * extension: assembly, cgo's sources, SWIG, and linked-in objects.
 */
const OTHER_GO_INPUTS = [
	".c",
	".cc",
	".cpp",
	".cxx",
	".m",
	".h",
	".hh",
	".hpp",
	".hxx",
	".f",
	".F",
	".for",
	".f90",
	".s",
	".S",
	".sx",
	".swig",
	".swigcxx",
	".syso",
];

/**
 * A `go` that records each build and writes the `-o` file, or fails when the
 * test says so, so no test needs a Go toolchain or the network.
 */
const FAKE_GO = `#!/bin/sh
echo "$PWD CGO_ENABLED=$CGO_ENABLED $*" >> "$FAKE_GO_LOG"
echo "GOWORK=$GOWORK GOFLAGS=$GOFLAGS" > "$FAKE_GO_LOG.env"
[ "$FAKE_GO_FAILS" = 1 ] && exit 1
while [ "$1" != -o ]; do shift; done
echo built > "$2"
`;

/**
 * A fetch that serves `released` by URL, a body or a bare status, answers 404
 * for anything else, and records what was asked for, so no test reaches GitHub.
 */
function fakeFetch(released: Record<string, string | number>, asked: string[]) {
	return async (url: string | URL | Request): Promise<Response> => {
		asked.push(String(url));
		const body = released[String(url)] ?? 404;
		return typeof body === "number"
			? new Response(null, { status: body })
			: new Response(body);
	};
}

/**
 * A fetch that accepts the connection and never answers, until its signal
 * aborts.
 */
function silentFetch(asked: string[]) {
	return (url: string | URL | Request, init?: RequestInit) =>
		new Promise<Response>((_, reject) => {
			asked.push(String(url));
			const signal = init?.signal;
			if (signal?.aborted) reject(signal.reason);
			signal?.addEventListener("abort", () => reject(signal.reason));
		});
}

/** Every timeout passes at once, as `AbortSignal.timeout` signals it. */
function timeOutAtOnce(): void {
	mock.method(AbortSignal, "timeout", () =>
		AbortSignal.abort(
			new DOMException(
				"The operation was aborted due to timeout",
				"TimeoutError",
			),
		),
	);
}

/** A 200 whose connection drops partway through the body. */
function droppedResponse(): Response {
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("partial"));
			controller.error(new TypeError("terminated"));
		},
	});
	return new Response(body);
}

function onHost(platform: NodeJS.Platform, arch: NodeJS.Architecture): void {
	Object.defineProperty(process, "platform", { value: platform });
	Object.defineProperty(process, "arch", { value: arch });
}

/** Longer ago than a build is kept unused. */
const MONTHS_AGO = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

describe("build", () => {
	let root: string;
	let builds: string;
	let released: Record<string, string | number>;
	let asked: string[];
	const saved = {
		path: process.env.PATH,
		xdg: process.env.XDG_DATA_HOME,
		platform: process.platform,
		arch: process.arch,
	};

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "playpen-build-"));
		await mkdir(join(root, "fake"));
		await writeFile(join(root, "fake", "go"), FAKE_GO);
		await chmod(join(root, "fake", "go"), 0o755);
		builds = join(root, "builds.log");
		process.env.PATH = `${join(root, "fake")}:${saved.path}`;
		process.env.XDG_DATA_HOME = join(root, "data");
		process.env.FAKE_GO_LOG = builds;
		process.env.FAKE_GO_FAILS = "0";
		mock.method(console, "error", () => {});
	});

	beforeEach(() => {
		released = {};
		asked = [];
		mock.method(globalThis, "fetch", fakeFetch(released, asked));
		onHost("linux", "x64");
	});

	afterEach(async () => {
		process.env.PATH = saved.path;
		process.env.XDG_DATA_HOME = saved.xdg;
		onHost(saved.platform, saved.arch);
		mock.restoreAll();
		await rm(root, { recursive: true, force: true });
	});

	/** Assigning `undefined` to `process.env` stores the string "undefined". */
	function restore(name: string, value: string | undefined): void {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}

	function binDir(): string {
		return join(root, "data", "playpen", "share", "bin");
	}

	async function buildCount(): Promise<number> {
		const log = await readFile(builds, "utf8").catch(() => "");
		return log.split("\n").filter((line) => line !== "").length;
	}

	describe("buildFuseview()", () => {
		describe("on first use, with no release for the source", () => {
			let binary: string;

			beforeEach(async () => {
				await buildFuseview();
				binary = await fuseviewBinary();
			});

			it("builds fuseview into the data directory, named for its source and recipe", async () => {
				const hash = await buildHash(FILTER, FUSEVIEW_RECIPE);
				assert.equal(binary, join(binDir(), `fuseview-${hash}`));
				assert.equal(await readFile(binary, "utf8"), "built\n");
			});

			it("builds from filter/, with the go on PATH", async () => {
				const [cwd] = (await readFile(builds, "utf8")).split(" ");
				assert.equal(cwd, FILTER);
			});

			it("builds statically, without build paths or a VCS stamp, as the release does", async () => {
				const build = (await readFile(builds, "utf8")).trim();
				assert.match(
					build,
					/ CGO_ENABLED=0 build -trimpath -buildvcs=false -ldflags=-s -w -o \S+ \.\/cmd\/fuseview$/,
				);
			});
		});

		describe("with a go.work and GOFLAGS set outside playpen", () => {
			const outside = {
				goWork: process.env.GOWORK,
				goFlags: process.env.GOFLAGS,
			};

			beforeEach(async () => {
				process.env.GOWORK = "/home/me/go.work";
				process.env.GOFLAGS = "-mod=mod";
				await buildFuseview();
			});

			afterEach(() => {
				restore("GOWORK", outside.goWork);
				restore("GOFLAGS", outside.goFlags);
			});

			it("builds filter/'s own module alone, as go.sum pins it", async () => {
				assert.equal(
					await readFile(`${builds}.env`, "utf8"),
					"GOWORK=off GOFLAGS=-mod=readonly\n",
				);
			});
		});

		describe("when the source was built before", () => {
			beforeEach(async () => {
				await buildFuseview();
			});

			it("reuses the build, without asking GitHub or building again", async () => {
				asked.length = 0;
				await buildFuseview();
				assert.deepEqual([asked, await buildCount()], [[], 1]);
			});
		});

		describe("with a release for the source", () => {
			let release: string;

			beforeEach(async () => {
				release = `https://github.com/AugeoCorp/playpen/releases/download/${await fuseviewName()}`;
				released[`${release}/fuseview-linux-amd64`] = "released\n";
				// sha256("released\n")
				released[`${release}/SHA256SUMS`] =
					"fdc935e6a3f33abdcfb4f5d7a335d408b2b988e7a5f8411d9f73349d1fab39be  fuseview-linux-amd64\n";
			});

			it("installs the released binary, executable", async () => {
				await buildFuseview();
				const binary = await fuseviewBinary();
				await access(binary, constants.X_OK);
				assert.equal(await readFile(binary, "utf8"), "released\n");
			});

			it("does not build", async () => {
				await buildFuseview();
				assert.equal(await buildCount(), 0);
			});

			it("marks the downloaded binary used again on reuse, so another build leaves it", async () => {
				await buildFuseview();
				const binary = await fuseviewBinary();
				await utimes(binary, MONTHS_AGO, MONTHS_AGO);
				await buildFuseview();
				const { mtimeMs } = await stat(binary);
				assert.ok(mtimeMs > MONTHS_AGO.getTime(), "not marked used");
			});

			it("removes builds of other source unused for a month, as a local build does", async () => {
				await mkdir(binDir(), { recursive: true });
				await writeFile(join(binDir(), "fuseview-0123abcd"), "unused");
				await utimes(
					join(binDir(), "fuseview-0123abcd"),
					MONTHS_AGO,
					MONTHS_AGO,
				);
				await buildFuseview();
				const binary = await fuseviewBinary();
				assert.deepEqual(await readdir(binDir()), [
					binary.slice(binDir().length + 1),
				]);
			});

			it("says what it is fetching before it asks", async () => {
				const errors = mock.method(console, "error", () => {});
				await buildFuseview();
				assert.equal(
					errors.mock.calls[0]?.arguments[0],
					`fetching the masking view from ${release}`,
				);
			});

			describe("when the connection drops partway through the binary", () => {
				beforeEach(() => {
					mock.method(globalThis, "fetch", async (url: string) =>
						url.endsWith("/SHA256SUMS")
							? new Response(released[url] as string)
							: droppedResponse(),
					);
				});

				it("builds instead, saying why", async () => {
					const errors = mock.method(console, "error", () => {});
					await buildFuseview();
					assert.deepEqual(
						[errors.mock.calls[1]?.arguments[0], await buildCount()],
						[
							`cannot read ${release}/fuseview-linux-amd64: terminated; building the masking view instead`,
							1,
						],
					);
				});
			});

			describe("whose SHA256SUMS does not list the binary", () => {
				beforeEach(() => {
					released[`${release}/SHA256SUMS`] =
						"fdc935e6a3f33abdcfb4f5d7a335d408b2b988e7a5f8411d9f73349d1fab39be  fuseview-darwin-arm64\n";
				});

				it("rejects, saying so", async () => {
					await assert.rejects(buildFuseview(), {
						message: `${release}/SHA256SUMS lists no fuseview-linux-amd64`,
					});
				});
			});

			describe("whose binary is missing", () => {
				beforeEach(() => {
					delete released[`${release}/fuseview-linux-amd64`];
				});

				it("rejects, rather than building", async () => {
					await assert.rejects(buildFuseview(), {
						message: `SHA256SUMS lists fuseview-linux-amd64, but ${release}/fuseview-linux-amd64 answered HTTP 404`,
					});
				});
			});

			describe("when GitHub fails while serving it", () => {
				beforeEach(() => {
					released[`${release}/fuseview-linux-amd64`] = 503;
				});

				it("builds instead", async () => {
					await buildFuseview();
					assert.equal(
						await readFile(await fuseviewBinary(), "utf8"),
						"built\n",
					);
				});
			});

			describe("whose checksum does not match", () => {
				beforeEach(() => {
					released[`${release}/fuseview-linux-amd64`] = "tampered\n";
				});

				it("refuses it, naming the mismatch", async () => {
					await assert.rejects(buildFuseview(), {
						// sha256("tampered\n"), then sha256("released\n")
						message: `refusing ${release}/fuseview-linux-amd64: its SHA-256 is 92e78d0b032962f47792a9fa95fd981ef63e1e3ef074d536d6304c75eddbe29f, but SHA256SUMS says fdc935e6a3f33abdcfb4f5d7a335d408b2b988e7a5f8411d9f73349d1fab39be`,
					});
				});

				it("leaves no binary and builds none in its place", async () => {
					await buildFuseview().catch(() => {});
					assert.deepEqual(
						[await readdir(binDir()), await buildCount()],
						[[], 0],
					);
				});
			});
		});

		describe("when GitHub cannot be reached", () => {
			beforeEach(() => {
				mock.method(globalThis, "fetch", async () => {
					throw new TypeError("fetch failed", {
						cause: new Error("getaddrinfo ENOTFOUND github.com"),
					});
				});
			});

			it("says what failed", async () => {
				const errors = mock.method(console, "error", () => {});
				await buildFuseview();
				assert.equal(
					errors.mock.calls[1]?.arguments[0],
					`cannot reach https://github.com/AugeoCorp/playpen/releases/download/${await fuseviewName()}/SHA256SUMS: Error: getaddrinfo ENOTFOUND github.com; building the masking view instead`,
				);
			});

			it("builds instead", async () => {
				await buildFuseview();
				assert.equal(await buildCount(), 1);
			});
		});

		describe("when GitHub accepts the connection and never answers", () => {
			beforeEach(() => {
				mock.method(globalThis, "fetch", silentFetch(asked));
				timeOutAtOnce();
			});

			it("gives up after the timeout and builds instead, saying why", async () => {
				const errors = mock.method(console, "error", () => {});
				await buildFuseview();
				assert.deepEqual(
					[errors.mock.calls[1]?.arguments[0], await buildCount()],
					[
						`cannot reach https://github.com/AugeoCorp/playpen/releases/download/${await fuseviewName()}/SHA256SUMS: timed out after 30 s; building the masking view instead`,
						1,
					],
				);
			});
		});

		describe("when GitHub answers with a server error", () => {
			beforeEach(async () => {
				released[
					`https://github.com/AugeoCorp/playpen/releases/download/${await fuseviewName()}/SHA256SUMS`
				] = 500;
			});

			it("builds instead", async () => {
				await buildFuseview();
				assert.equal(await buildCount(), 1);
			});
		});

		describe("on linux, not amd64", () => {
			beforeEach(() => {
				onHost("linux", "arm64");
			});

			it("builds without asking GitHub", async () => {
				await buildFuseview();
				assert.deepEqual([asked, await buildCount()], [[], 1]);
			});
		});

		describe("on amd64, not linux", () => {
			beforeEach(() => {
				onHost("darwin", "x64");
			});

			it("builds without asking GitHub", async () => {
				await buildFuseview();
				assert.deepEqual([asked, await buildCount()], [[], 1]);
			});
		});

		describe("with builds of other source in the data directory", () => {
			beforeEach(async () => {
				await mkdir(binDir(), { recursive: true });
				await writeFile(join(binDir(), "fuseview-0123abcd"), "unused");
				await utimes(
					join(binDir(), "fuseview-0123abcd"),
					MONTHS_AGO,
					MONTHS_AGO,
				);
				await writeFile(
					join(binDir(), "fuseview-4567cdef"),
					"another checkout's",
				);
				await writeFile(join(binDir(), "fuseview-0123abcd.99.tmp"), "");
				await utimes(
					join(binDir(), "fuseview-0123abcd.99.tmp"),
					MONTHS_AGO,
					MONTHS_AGO,
				);
			});

			it("removes only builds unused for a month, and leaves another build's temporary file", async () => {
				await buildFuseview();
				const binary = await fuseviewBinary();
				const names = await readdir(binDir());
				assert.deepEqual(
					names.sort(),
					[
						"fuseview-0123abcd.99.tmp",
						"fuseview-4567cdef",
						binary.slice(binDir().length + 1),
					].sort(),
				);
			});
		});

		describe("when the source was built and then left unused", () => {
			beforeEach(async () => {
				await buildFuseview();
				const binary = await fuseviewBinary();
				await utimes(binary, MONTHS_AGO, MONTHS_AGO);
			});

			it("marks the build used again, so another checkout's build leaves it", async () => {
				await buildFuseview();
				const { mtimeMs } = await stat(await fuseviewBinary());
				assert.ok(mtimeMs > MONTHS_AGO.getTime(), "not marked used");
			});
		});

		describe("when the build fails", () => {
			beforeEach(() => {
				process.env.FAKE_GO_FAILS = "1";
			});

			it("rejects, saying the build failed", async () => {
				await assert.rejects(buildFuseview(), {
					message: "cannot build the masking view: go build exited 1",
				});
			});

			it("leaves no binary for the next start to take as built", async () => {
				await buildFuseview().catch(() => {});
				assert.deepEqual(await readdir(binDir()), []);
			});
		});

		describe("without go on PATH, and no release for the source", () => {
			beforeEach(() => {
				process.env.PATH = "/nonexistent";
			});

			it("rejects, with why each way to get the view failed", async () => {
				await assert.rejects(buildFuseview(), {
					message: `cannot get the masking view: https://github.com/AugeoCorp/playpen/releases/download/${await fuseviewName()}/SHA256SUMS answered HTTP 404, and \`go\` cannot run (spawn go ENOENT). Masked projects need the fuseview release, published for linux/amd64, or Go 1.21 or newer on PATH`,
				});
			});
		});
	});

	describe("fuseviewBinary()", () => {
		describe("before a build", () => {
			it("refuses rather than build, since only start builds", async () => {
				await assert.rejects(fuseviewBinary(), /playpen start builds it/);
				assert.equal(await buildCount(), 0);
			});
		});
	});

	describe("releaseUnavailable()", () => {
		let name: string;

		beforeEach(async () => {
			name = await fuseviewName();
			released[
				`https://github.com/AugeoCorp/playpen/releases/download/${name}/SHA256SUMS`
			] = "";
		});

		it("is undefined when the source has a release", async () => {
			assert.equal(await releaseUnavailable(name), undefined);
		});

		it("names the URL that has none", async () => {
			assert.equal(
				await releaseUnavailable("fuseview-0123abcd"),
				"https://github.com/AugeoCorp/playpen/releases/download/fuseview-0123abcd/SHA256SUMS answered HTTP 404",
			);
		});

		describe("when GitHub accepts the connection and never answers", () => {
			beforeEach(() => {
				mock.method(globalThis, "fetch", silentFetch(asked));
				timeOutAtOnce();
			});

			it("names the timeout", async () => {
				assert.equal(
					await releaseUnavailable(name),
					`cannot reach https://github.com/AugeoCorp/playpen/releases/download/${name}/SHA256SUMS: timed out after 30 s`,
				);
			});
		});

		describe("on a host other than linux/amd64", () => {
			beforeEach(() => {
				onHost("darwin", "arm64");
			});

			it("names the platform, without asking GitHub", async () => {
				assert.deepEqual(
					[await releaseUnavailable(name), asked],
					["no fuseview release is published for darwin/arm64", []],
				);
			});
		});
	});

	describe("buildHash()", () => {
		let source: string;
		let before: string;

		beforeEach(async () => {
			source = join(root, "source");
			await mkdir(join(source, "cmd"), { recursive: true });
			await writeFile(join(source, "go.mod"), "module m\n");
			await writeFile(join(source, "cmd", "main.go"), "package main\n");
			before = await buildHash(source, FUSEVIEW_RECIPE);
		});

		it("is the same for the same files", async () => {
			assert.equal(await buildHash(source, FUSEVIEW_RECIPE), before);
		});

		it("changes when a file's contents change", async () => {
			await writeFile(join(source, "cmd", "main.go"), "package main\n\n");
			assert.notEqual(await buildHash(source, FUSEVIEW_RECIPE), before);
		});

		it("changes when a file is renamed", async () => {
			await rename(join(source, "cmd", "main.go"), join(source, "cmd", "m.go"));
			assert.notEqual(await buildHash(source, FUSEVIEW_RECIPE), before);
		});

		it("changes when a file is added", async () => {
			await writeFile(join(source, "go.sum"), "");
			assert.notEqual(await buildHash(source, FUSEVIEW_RECIPE), before);
		});

		it("ignores files the Go build does not read", async () => {
			await writeFile(join(source, "cmd", "fuseview"), "a stray build");
			await writeFile(join(source, ".DS_Store"), "");
			assert.equal(await buildHash(source, FUSEVIEW_RECIPE), before);
		});

		it("changes when the recipe changes", async () => {
			const recipe = {
				...FUSEVIEW_RECIPE,
				env: { ...FUSEVIEW_RECIPE.env, CGO_ENABLED: "1" },
			};
			assert.notEqual(await buildHash(source, recipe), before);
		});
	});

	describe("filter/", () => {
		/** buildHash() reads only these; a build input it skipped would leave a stale name. */
		it("holds no Go build input but .go files, go.mod and go.sum", async () => {
			const entries = await readdir(FILTER, {
				recursive: true,
				withFileTypes: true,
			});
			const files = entries.filter((entry) => entry.isFile());
			const others = files
				.filter((entry) => OTHER_GO_INPUTS.includes(extname(entry.name)))
				.map((entry) => entry.name);
			const embeds = await Promise.all(
				files
					.filter((entry) => entry.name.endsWith(".go"))
					.map(async (entry) => {
						const path = join(entry.parentPath, entry.name);
						return /^\/\/go:embed /m.test(await readFile(path, "utf8"))
							? entry.name
							: undefined;
					}),
			);
			assert.deepEqual(
				[others, embeds.filter((name) => name !== undefined)],
				[[], []],
			);
		});
	});
});
