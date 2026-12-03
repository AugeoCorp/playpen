import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { type View, viewPaths } from "../share/view.ts";

/** Everything the helper asked of the view, in order. */
const calls: string[] = [];
/** The view a killed helper left running, if any. */
let running: View | undefined;

function viewWith(masked: string[], name: string): View {
	return {
		path: "/data/share/project-0123abcd/mount",
		masked,
		version: 1,
		alive: async () => true,
		probe: async () => true,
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

const { viewForBoot } = await import("./helper.ts");

const SANDBOX = "project-0123abcd";
const INSTANCE = "playpen-project-0123abcd";
const REQUEST = { project: "/home/me/api", masked: [".env", "secrets"] };

describe("viewForBoot()", () => {
	let root: string;
	const saved = { xdg: process.env.XDG_DATA_HOME, lima: process.env.LIMA_HOME };

	beforeEach(() => {
		calls.length = 0;
		running = undefined;
		mock.method(console, "error", () => {});
	});

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "playpen-viewforboot-"));
		process.env.XDG_DATA_HOME = join(root, "data");
		process.env.LIMA_HOME = join(root, "lima");
	});

	afterEach(async () => {
		process.env.XDG_DATA_HOME = saved.xdg;
		process.env.LIMA_HOME = saved.lima;
		await rm(root, { recursive: true, force: true });
	});

	/** The clone's lima.yaml, holding just the project's share. */
	async function cloneShares(share: object): Promise<void> {
		await mkdir(join(root, "lima", INSTANCE), { recursive: true });
		await writeFile(
			join(root, "lima", INSTANCE, "lima.yaml"),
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

	describe("when no view is asked for", () => {
		describe("with a clone that shares the project itself", () => {
			beforeEach(async () => {
				await cloneShares(SHARES_PROJECT);
			});

			it("boots with no view", async () => {
				const view = await viewForBoot(SANDBOX, INSTANCE, undefined, false);
				assert.equal(view, undefined);
				assert.deepEqual(calls, []);
			});
		});

		describe("with a clone that shares the view's mountpoint", () => {
			beforeEach(async () => {
				await cloneShares(sharesView());
			});

			it("refuses rather than show the guest an empty directory, saying how to rebuild", async () => {
				await assert.rejects(viewForBoot(SANDBOX, INSTANCE, undefined, false), {
					message:
						`${INSTANCE} shares the masking view's mountpoint, but no view was asked for, so the guest would see an empty directory\n` +
						"  rebuild it: playpen remove --yes && playpen start",
				});
				assert.deepEqual(calls, []);
			});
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
