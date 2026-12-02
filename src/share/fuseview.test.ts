import assert from "node:assert/strict";
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { isLive } from "../session/proc.ts";
import type { View } from "./view.ts";

/** The fake `fuseview` the module under test is handed in place of a build. */
let binary = "";

mock.module("./build.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: { fuseviewBinary: async () => binary },
});

/**
 * The fake mounts nothing, so it leaves a `mounted` file beside itself while
 * it would hold the mount, as connection 42. fusectl is never mounted here.
 */
mock.module("./mountinfo.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		async mountAt(path: string) {
			const marker = join(dirname(binary), "mounted");
			const held = await access(marker).then(
				() => true,
				() => false,
			);
			return held && path.endsWith("/mount") ? { minor: 42 } : undefined;
		},
	},
});

const { liveView, startView } = await import("./fuseview.ts");
const { readViewRecord, writeViewRecord } = await import("./view.ts");

/** Records its arguments, says it is mounted, and unmounts on SIGTERM. */
const SERVES = `#!/bin/sh
echo "$@" > "$(dirname "$0")/args"
touch "$(dirname "$0")/mounted"
trap 'rm "$(dirname "$0")/mounted"; exit 0' TERM
echo ready
while :; do sleep 0.05; done
`;

/** Says it is mounted without mounting anything. */
const LIES = `#!/bin/sh
echo ready
while :; do sleep 0.05; done
`;

const FAILS = `#!/bin/sh
echo "fuseview: cannot mount" >&2
exit 1
`;

const SANDBOX = "project-0123abcd";

describe("fuseview", () => {
	let root: string;
	const saved = process.env.XDG_DATA_HOME;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "playpen-fuseview-"));
		process.env.XDG_DATA_HOME = join(root, "data");
	});

	afterEach(async () => {
		process.env.XDG_DATA_HOME = saved;
		await rm(root, { recursive: true, force: true });
	});

	async function fake(script: string): Promise<void> {
		binary = join(root, "fuseview");
		await writeFile(binary, script);
		await chmod(binary, 0o755);
	}

	function mountpoint(): string {
		return join(root, "data", "playpen", "share", SANDBOX, "mount");
	}

	describe("startView()", () => {
		describe("when fuseview mounts", () => {
			let view: View;

			beforeEach(async () => {
				await fake(SERVES);
				view = await startView(SANDBOX, "/home/me/api", [".env", "secrets"]);
			});

			afterEach(async () => {
				await view.stop();
			});

			it("returns the mountpoint as the view's path", () => {
				assert.equal(view.path, mountpoint());
			});

			it("hands fuseview the project, the mountpoint and the masks", async () => {
				const args = await readFile(join(root, "args"), "utf8");
				assert.equal(args, `/home/me/api ${mountpoint()} .env secrets\n`);
			});

			it("records the running view and its masks for a later helper", async () => {
				const running = await liveView(SANDBOX);
				assert.deepEqual(running?.masked, [".env", "secrets"]);
			});

			it("records the view's FUSE connection, for aborting it", async () => {
				assert.equal((await readViewRecord(SANDBOX))?.connection, 42);
			});
		});

		describe("when fuseview says ready with nothing mounted", () => {
			beforeEach(async () => {
				await fake(LIES);
			});

			it("rejects, naming the empty mountpoint", async () => {
				await assert.rejects(startView(SANDBOX, "/home/me/api", [".env"]), {
					message: `fuseview said ready, but nothing is mounted at ${mountpoint()}`,
				});
			});

			it("records no view", async () => {
				await startView(SANDBOX, "/home/me/api", [".env"]).catch(() => {});
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});

		describe("when fuseview exits before it is mounted", () => {
			beforeEach(async () => {
				await fake(FAILS);
			});

			it("rejects, saying it exited", async () => {
				await assert.rejects(startView(SANDBOX, "/home/me/api", [".env"]), {
					message: "fuseview exited 1 before the view was mounted",
				});
			});

			it("records no view", async () => {
				await startView(SANDBOX, "/home/me/api", [".env"]).catch(() => {});
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});
	});

	describe("stop()", () => {
		let view: View;

		beforeEach(async () => {
			await fake(SERVES);
			view = await startView(SANDBOX, "/home/me/api", [".env"]);
		});

		it("ends the view's process", async () => {
			const record = await readViewRecord(SANDBOX);
			await view.stop();
			assert.ok(record !== undefined, "no view was recorded");
			assert.equal(await isLive(record), false);
		});

		it("forgets the view", async () => {
			await view.stop();
			assert.equal(await liveView(SANDBOX), undefined);
		});
	});

	describe("kill()", () => {
		let view: View;

		beforeEach(async () => {
			await fake(SERVES);
			view = await startView(SANDBOX, "/home/me/api", [".env"]);
		});

		describe("with the view stopped by SIGSTOP", () => {
			beforeEach(async () => {
				const record = await readViewRecord(SANDBOX);
				process.kill(record?.pid ?? 0, "SIGSTOP");
			});

			it("ends the view's process", async () => {
				await view.kill();
				assert.equal(await view.alive(), false);
			});
		});
	});

	describe("liveView()", () => {
		describe("without a view ever started", () => {
			it("finds none", async () => {
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});

		describe("with a view recorded on an earlier boot", () => {
			beforeEach(async () => {
				await mkdir(dirname(mountpoint()), { recursive: true });
				await writeViewRecord(SANDBOX, {
					pid: process.pid,
					start: "1",
					boot: "an earlier boot",
					masked: [".env"],
					connection: 42,
				});
			});

			it("finds none", async () => {
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});
	});
});
