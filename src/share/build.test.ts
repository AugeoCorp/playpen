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
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
	fuseviewBinary,
	fuseviewName,
	hasRelease,
	sourceHash,
} from "./build.ts";

/**
 * A `go` that records each build and writes the `-o` file, or fails when the
 * test says so, so no test needs a Go toolchain or the network.
 */
const FAKE_GO = `#!/bin/sh
echo "$PWD $*" >> "$FAKE_GO_LOG"
[ "$FAKE_GO_FAILS" = 1 ] && exit 1
while [ "$1" != -o ]; do shift; done
echo built > "$2"
`;

/**
 * A fetch that serves `released` by URL and answers 404 for anything else, and
 * records what was asked for, so no test reaches GitHub.
 */
function fakeFetch(released: Record<string, string>, asked: string[]) {
	return async (url: string | URL | Request): Promise<Response> => {
		asked.push(String(url));
		const body = released[String(url)];
		return body === undefined
			? new Response("Not Found", { status: 404 })
			: new Response(body);
	};
}

function onHost(platform: NodeJS.Platform, arch: NodeJS.Architecture): void {
	Object.defineProperty(process, "platform", { value: platform });
	Object.defineProperty(process, "arch", { value: arch });
}

describe("build", () => {
	let root: string;
	let builds: string;
	let released: Record<string, string>;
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

	function binDir(): string {
		return join(root, "data", "playpen", "share", "bin");
	}

	async function buildCount(): Promise<number> {
		const log = await readFile(builds, "utf8").catch(() => "");
		return log.split("\n").filter((line) => line !== "").length;
	}

	describe("fuseviewBinary()", () => {
		describe("on first use, with no release for the source", () => {
			let binary: string;

			beforeEach(async () => {
				binary = await fuseviewBinary();
			});

			it("builds fuseview into the data directory, named for its source", async () => {
				const hash = await sourceHash(
					new URL("../../filter", import.meta.url).pathname,
				);
				assert.equal(binary, join(binDir(), `fuseview-${hash}`));
				assert.equal(await readFile(binary, "utf8"), "built\n");
			});

			it("builds from filter/, with the go on PATH", async () => {
				const filter = new URL("../../filter", import.meta.url).pathname;
				const [cwd, ...args] = (await readFile(builds, "utf8"))
					.trim()
					.split(" ");
				assert.equal(cwd, filter);
				assert.deepEqual([args[0], args.at(-1)], ["build", "./cmd/fuseview"]);
			});
		});

		describe("when the source was built before", () => {
			beforeEach(async () => {
				await fuseviewBinary();
			});

			it("reuses the build, without asking GitHub or building again", async () => {
				asked.length = 0;
				await fuseviewBinary();
				assert.deepEqual([asked, await buildCount()], [[], 1]);
			});
		});

		describe("with a release for the source", () => {
			let release: string;

			beforeEach(async () => {
				release = `https://github.com/AugeoCorp/playpen/releases/download/${await fuseviewName()}`;
				released[`${release}/fuseview-linux-amd64`] = "released\n";
				released[`${release}/SHA256SUMS`] =
					"fdc935e6a3f33abdcfb4f5d7a335d408b2b988e7a5f8411d9f73349d1fab39be  fuseview-linux-amd64\n";
			});

			it("installs the released binary, executable", async () => {
				const binary = await fuseviewBinary();
				await access(binary, constants.X_OK);
				assert.equal(await readFile(binary, "utf8"), "released\n");
			});

			it("does not build", async () => {
				await fuseviewBinary();
				assert.equal(await buildCount(), 0);
			});

			describe("whose SHA256SUMS does not list the binary", () => {
				beforeEach(() => {
					released[`${release}/SHA256SUMS`] =
						"fdc935e6a3f33abdcfb4f5d7a335d408b2b988e7a5f8411d9f73349d1fab39be  fuseview-darwin-arm64\n";
				});

				it("rejects, saying so", async () => {
					await assert.rejects(fuseviewBinary(), {
						message: `${release}/SHA256SUMS lists no fuseview-linux-amd64`,
					});
				});
			});

			describe("whose checksum does not match", () => {
				beforeEach(() => {
					released[`${release}/fuseview-linux-amd64`] = "tampered\n";
				});

				it("refuses it, naming the mismatch", async () => {
					await assert.rejects(fuseviewBinary(), {
						message: `refusing ${release}/fuseview-linux-amd64: its SHA-256 is 92e78d0b032962f47792a9fa95fd981ef63e1e3ef074d536d6304c75eddbe29f, but SHA256SUMS says fdc935e6a3f33abdcfb4f5d7a335d408b2b988e7a5f8411d9f73349d1fab39be`,
					});
				});

				it("leaves no binary and builds none in its place", async () => {
					await fuseviewBinary().catch(() => {});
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

			it("rejects, saying what failed", async () => {
				await assert.rejects(fuseviewBinary(), {
					message: `cannot download https://github.com/AugeoCorp/playpen/releases/download/${await fuseviewName()}/SHA256SUMS: Error: getaddrinfo ENOTFOUND github.com`,
				});
			});
		});

		describe("on a host other than linux/amd64", () => {
			beforeEach(() => {
				onHost("linux", "arm64");
			});

			it("builds without asking GitHub", async () => {
				await fuseviewBinary();
				assert.deepEqual([asked, await buildCount()], [[], 1]);
			});
		});

		describe("with builds of older source in the data directory", () => {
			beforeEach(async () => {
				await mkdir(binDir(), { recursive: true });
				await writeFile(join(binDir(), "fuseview-0123abcd"), "old");
				await writeFile(join(binDir(), "fuseview-0123abcd.99.tmp"), "");
			});

			it("removes the older builds and leaves another build's temporary file", async () => {
				const binary = await fuseviewBinary();
				const names = await readdir(binDir());
				assert.deepEqual(names.sort(), [
					"fuseview-0123abcd.99.tmp",
					binary.slice(binDir().length + 1),
				]);
			});
		});

		describe("when the build fails", () => {
			beforeEach(() => {
				process.env.FAKE_GO_FAILS = "1";
			});

			it("rejects, saying the build failed", async () => {
				await assert.rejects(fuseviewBinary(), {
					message: "cannot build the masking view: go build exited 1",
				});
			});

			it("leaves no binary for the next start to take as built", async () => {
				await fuseviewBinary().catch(() => {});
				assert.deepEqual(await readdir(binDir()), []);
			});
		});

		describe("without go on PATH, and no release for the source", () => {
			beforeEach(() => {
				process.env.PATH = "/nonexistent";
			});

			it("rejects, naming both ways to get the view", async () => {
				await assert.rejects(fuseviewBinary(), {
					message:
						"cannot build the masking view: masked projects need the fuseview release for this source, published for linux/amd64, or `go` 1.21 or newer on PATH",
				});
			});
		});
	});

	describe("hasRelease()", () => {
		let name: string;

		beforeEach(async () => {
			name = await fuseviewName();
			released[
				`https://github.com/AugeoCorp/playpen/releases/download/${name}/SHA256SUMS`
			] = "";
		});

		it("is true when the source has a release", async () => {
			assert.equal(await hasRelease(name), true);
		});

		it("is false when it has none", async () => {
			assert.equal(await hasRelease("fuseview-0123abcd"), false);
		});

		describe("on a host other than linux/amd64", () => {
			beforeEach(() => {
				onHost("darwin", "arm64");
			});

			it("is false without asking GitHub", async () => {
				assert.deepEqual([await hasRelease(name), asked], [false, []]);
			});
		});
	});

	describe("sourceHash()", () => {
		let source: string;
		let before: string;

		beforeEach(async () => {
			source = join(root, "source");
			await mkdir(join(source, "cmd"), { recursive: true });
			await writeFile(join(source, "go.mod"), "module m\n");
			await writeFile(join(source, "cmd", "main.go"), "package main\n");
			before = await sourceHash(source);
		});

		it("is the same for the same files", async () => {
			assert.equal(await sourceHash(source), before);
		});

		it("changes when a file's contents change", async () => {
			await writeFile(join(source, "cmd", "main.go"), "package main\n\n");
			assert.notEqual(await sourceHash(source), before);
		});

		it("changes when a file is renamed", async () => {
			await rename(join(source, "cmd", "main.go"), join(source, "cmd", "m.go"));
			assert.notEqual(await sourceHash(source), before);
		});

		it("changes when a file is added", async () => {
			await writeFile(join(source, "go.sum"), "");
			assert.notEqual(await sourceHash(source), before);
		});
	});
});
