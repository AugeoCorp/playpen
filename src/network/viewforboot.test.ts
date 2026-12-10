import assert from "node:assert/strict";
import * as childProcessReal from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import * as limaReal from "../lima/client.ts";
import { type View, viewPaths, writeViewRequest } from "../share/view.ts";
import { type TempDataHome, tempDataHome } from "../testing/tempdatahome.ts";
import * as fenceReal from "./fence.ts";
import { fencePaths, writePolicy } from "./fence.ts";
import * as gatekeeperReal from "./gatekeeper.ts";
import { DENY_HOST, type Policy, PROBE_HOST } from "./policy.ts";
import * as socatReal from "./socat.ts";

const SANDBOX = "project-0123abcd";
const INSTANCE = "playpen-project-0123abcd";
const REQUEST = { project: "/home/me/api", masked: [".env", "secrets"] };
const NOTHING_ALLOWED: Policy = {
	allow: [],
	mode: "enforce",
	ports: [],
	secrets: [],
};

/** Everything the helper asked of the view, the gatekeeper and the VM, in order. */
const calls: string[] = [];
/** The view a killed helper left running, if any. */
let running: View | undefined;
/** Whether the VM the helper boots comes up inside the fence. */
let insideComesUp = true;

function viewWith(masked: string[], name: string): View {
	return {
		path: "/data/share/project-0123abcd/mount",
		masked,
		version: 1,
		alive: async () => true,
		probe: async () => {},
		kill: async () => {},
		stop: async () => {
			calls.push(`stop the ${name} view`);
		},
	};
}

mock.module("../share/platform.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		liveView: async () => running,
		async startView(_sandbox: string, project: string, masked: string[]) {
			calls.push(`start a view of ${project} masking ${masked.join(", ")}`);
			return viewWith(masked, "new");
		},
	},
});

mock.module("./gatekeeper.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		...gatekeeperReal,
		async startGatekeeper() {
			calls.push("start the gatekeeper");
			return { port: 1, close: async () => {} };
		},
	},
});

/** A process that runs until it is killed, as socat and a booted VM do. */
function runs(): EventEmitter {
	return Object.assign(new EventEmitter(), { kill: () => true });
}

/** A process that has exited by the time anything listens for it. */
function exits(): EventEmitter {
	const child = runs();
	child.on("newListener", (event) => {
		if (event === "exit") queueMicrotask(() => child.emit("exit", 1));
	});
	return child;
}

mock.module("node:child_process", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		...childProcessReal,
		/** bwrap, booting the VM inside the fence; nothing else is spawned. */
		spawn(command: string) {
			if (command !== "bwrap") throw new Error(`unexpected spawn: ${command}`);
			calls.push("boot the VM inside the fence");
			if (!insideComesUp) return exits();
			writeFileSync(fencePaths(SANDBOX).ready, "22\n");
			return runs();
		},
	},
});

mock.module("./socat.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: { ...socatReal, spawnSocat: runs },
});

mock.module("../lima/client.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		...limaReal,
		/** Gone as soon as the helper first looks. */
		get: async () => null,
		/** The guest's egress probe, logged by the gatekeeper as it answers. */
		async runScript() {
			const entry = (host: string, verdict: string) =>
				`${JSON.stringify({ time: "", host, port: 80, verdict, reason: "" })}\n`;
			await appendFile(
				fencePaths(SANDBOX).gatekeeperLog,
				entry(PROBE_HOST, "probe") + entry(DENY_HOST, "deny"),
			);
			return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
		},
	},
});

mock.module("./fence.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		...fenceReal,
		/** A pkill on the host; none are left in a test. */
		killFenceLeftovers: async () => {},
	},
});

const { runHelper, viewForBoot } = await import("./helper.ts");

describe("helper", () => {
	let home: TempDataHome;
	const savedLimaHome = process.env.LIMA_HOME;

	beforeEach(() => {
		calls.length = 0;
		running = undefined;
		insideComesUp = true;
		mock.method(console, "error", () => {});
	});

	beforeEach(async () => {
		home = await tempDataHome();
		process.env.LIMA_HOME = join(home.root, "lima");
	});

	afterEach(async () => {
		process.env.LIMA_HOME = savedLimaHome;
		await home.remove();
	});

	/** The clone's lima.yaml, holding just the project's share. */
	async function cloneShares(share: object): Promise<void> {
		await mkdir(join(home.root, "lima", INSTANCE), { recursive: true });
		await writeFile(
			join(home.root, "lima", INSTANCE, "lima.yaml"),
			`{"mounts": ${JSON.stringify([share])}}\n`,
		);
	}

	const SHARES_PROJECT = { location: "/home/me/api", writable: true };
	/** A function: the view's path depends on the data directory each test sets. */
	function sharesView(): object {
		return {
			location: viewPaths(SANDBOX).mount,
			mountPoint: "/home/me/api",
			writable: true,
		};
	}

	describe("viewForBoot()", () => {
		describe("when no view is asked for", () => {
			it("boots with no view", async () => {
				const view = await viewForBoot(SANDBOX, INSTANCE, undefined, false);
				assert.equal(view, undefined);
				assert.deepEqual(calls, []);
			});
		});

		describe("when masks are asked for and the clone shares the project itself", () => {
			beforeEach(async () => {
				await cloneShares(SHARES_PROJECT);
			});

			it("refuses a fresh boot, since the guest would read the masked paths, saying how to rebuild", async () => {
				await assert.rejects(viewForBoot(SANDBOX, INSTANCE, REQUEST, false), {
					message:
						`${INSTANCE} shares the project directly, so its masked paths would be readable\n` +
						"  rebuild it: playpen remove --yes && playpen start",
				});
				assert.deepEqual(calls, []);
			});

			it("reattaches to a VM already running that way with no view, leaving start's warning to say so", async () => {
				const view = await viewForBoot(SANDBOX, INSTANCE, REQUEST, true);
				assert.equal(view, undefined);
				assert.deepEqual(calls, []);
			});
		});

		describe("when the VM boots fresh", () => {
			beforeEach(async () => {
				await cloneShares(sharesView());
			});

			it("starts a view of the project with the requested masks", async () => {
				await viewForBoot(SANDBOX, INSTANCE, REQUEST, false);
				assert.deepEqual(calls, [
					"start a view of /home/me/api masking .env, secrets",
				]);
			});

			describe("with a view a killed helper left running", () => {
				beforeEach(() => {
					running = viewWith([".env"], "old");
				});

				it("stops it before starting one with the masks asked for now", async () => {
					await viewForBoot(SANDBOX, INSTANCE, REQUEST, false);
					assert.deepEqual(calls, [
						"stop the old view",
						"start a view of /home/me/api masking .env, secrets",
					]);
				});
			});
		});

		describe("when reattaching to a running VM", () => {
			beforeEach(async () => {
				await cloneShares(sharesView());
			});

			describe("with its view still running", () => {
				beforeEach(() => {
					running = viewWith([".env"], "old");
				});

				it("adopts that view and starts none", async () => {
					const view = await viewForBoot(SANDBOX, INSTANCE, REQUEST, true);
					assert.equal(view, running);
					assert.deepEqual(calls, []);
				});
			});

			describe("without its view", () => {
				it("refuses, saying how to restart the sandbox", async () => {
					await assert.rejects(viewForBoot(SANDBOX, INSTANCE, REQUEST, true), {
						message:
							"the masking view this VM was started with is gone, so the guest has no project\n" +
							"  restart it: playpen stop && playpen start",
					});
				});
			});
		});
	});

	describe("runHelper()", () => {
		let code: number;

		beforeEach(async () => {
			await writePolicy(SANDBOX, NOTHING_ALLOWED);
			await writeViewRequest(SANDBOX, REQUEST);
		});

		// What `spawnHelper` writes for a project with no secrets.
		const savedStdin = process.stdin;
		beforeEach(() => {
			Object.defineProperty(process, "stdin", {
				value: Readable.from(["[]"]),
				configurable: true,
			});
		});

		afterEach(() => {
			Object.defineProperty(process, "stdin", {
				value: savedStdin,
				configurable: true,
			});
		});

		describe("when masks are asked for and the clone shares the project itself", () => {
			beforeEach(async () => {
				await cloneShares(SHARES_PROJECT);
				code = await runHelper(SANDBOX, INSTANCE);
			});

			it("refuses the boot", () => {
				assert.equal(code, 1);
			});

			it("mounts no view, starts no gatekeeper and boots nothing", () => {
				assert.deepEqual(calls, []);
			});
		});

		describe("when the clone shares the view", () => {
			beforeEach(async () => {
				await cloneShares(sharesView());
			});

			describe("as the VM comes up inside the fence and later stops", () => {
				beforeEach(async () => {
					await runHelper(SANDBOX, INSTANCE);
				});

				it("mounts the view before it starts the gatekeeper and boots the VM", () => {
					assert.deepEqual(calls.slice(0, 3), [
						"start a view of /home/me/api masking .env, secrets",
						"start the gatekeeper",
						"boot the VM inside the fence",
					]);
				});

				it("stops the view once the VM is gone", () => {
					assert.equal(calls.at(-1), "stop the new view", calls.join("\n"));
				});
			});

			describe("as the VM does not come up inside the fence", () => {
				beforeEach(async () => {
					insideComesUp = false;
					code = await runHelper(SANDBOX, INSTANCE);
				});

				it("fails the boot", () => {
					assert.equal(code, 1);
				});

				it("stops the view", () => {
					assert.equal(calls.at(-1), "stop the new view", calls.join("\n"));
				});
			});
		});
	});
});
