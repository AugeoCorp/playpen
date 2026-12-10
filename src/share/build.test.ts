import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { type TempDataHome, tempDataHome } from "../testing/tempdatahome.ts";
import {
	buildFuseview,
	FUSEVIEW_VERSION,
	fuseviewBinary,
	fuseviewName,
} from "./build.ts";

const FILTER = new URL("../../filter", import.meta.url).pathname;

/**
 * A `go` that records each build and writes the `-o` file, or, when the test
 * says so, fails partway through writing it, so no test needs a Go toolchain
 * or the network.
 */
const FAKE_GO = `#!/bin/sh
echo "$PWD CGO_ENABLED=$CGO_ENABLED $*" >> "$FAKE_GO_LOG"
echo "GOWORK=$GOWORK GOFLAGS=$GOFLAGS" > "$FAKE_GO_LOG.env"
while [ "$1" != -o ]; do shift; done
if [ "$FAKE_GO_FAILS" = 1 ]; then echo partial > "$2"; exit 1; fi
echo built > "$2"
`;

describe("build", () => {
	let home: TempDataHome;
	let root: string;
	let builds: string;
	const savedPath = process.env.PATH;

	beforeEach(async () => {
		home = await tempDataHome();
		root = home.root;
	});

	beforeEach(async () => {
		await mkdir(join(root, "fake"));
		await writeFile(join(root, "fake", "go"), FAKE_GO);
		await chmod(join(root, "fake", "go"), 0o755);
		builds = join(root, "builds.log");
		process.env.PATH = `${join(root, "fake")}:${savedPath}`;
		process.env.FAKE_GO_LOG = builds;
		process.env.FAKE_GO_FAILS = "0";
	});

	beforeEach(() => {
		mock.method(console, "error", () => {});
	});

	afterEach(async () => {
		process.env.PATH = savedPath;
		mock.restoreAll();
		await home.remove();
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
		describe("on first use", () => {
			let binary: string;

			beforeEach(async () => {
				await buildFuseview();
				binary = await fuseviewBinary();
			});

			it("builds fuseview into the data directory, named for its version", async () => {
				assert.equal(binary, join(binDir(), `fuseview-v${FUSEVIEW_VERSION}`));
				assert.equal(await readFile(binary, "utf8"), "built\n");
			});

			it("builds from filter/, with the go on PATH", async () => {
				const [cwd] = (await readFile(builds, "utf8")).split(" ");
				assert.equal(cwd, FILTER);
			});

			it("builds statically, without build paths or a VCS stamp", async () => {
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

		describe("when this version was built before", () => {
			beforeEach(async () => {
				await buildFuseview();
			});

			it("reuses the build", async () => {
				await buildFuseview();
				assert.equal(await buildCount(), 1);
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

		describe("without go on PATH", () => {
			beforeEach(() => {
				process.env.PATH = "/nonexistent";
			});

			it("rejects, naming the Go it needs", async () => {
				await assert.rejects(buildFuseview(), /needs `go` 1\.21 or newer/);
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

	describe("fuseviewName()", () => {
		it("names the binary by version", () => {
			assert.match(fuseviewName(), /^fuseview-v[0-9]+$/);
		});
	});
});
