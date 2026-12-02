import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { View } from "../share/view.ts";

/** Everything the helper asked of the view, in order. */
const calls: string[] = [];
/** The view a killed helper left running, if any. */
let running: View | undefined;

function viewWith(masked: string[], name: string): View {
	return {
		path: "/data/share/project-0123abcd/mount",
		masked,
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

const { viewForBoot } = await import("./helper.ts");

const SANDBOX = "project-0123abcd";
const REQUEST = { project: "/home/me/api", masked: [".env", "secrets"] };

describe("viewForBoot()", () => {
	beforeEach(() => {
		calls.length = 0;
		running = undefined;
		mock.method(console, "error", () => {});
	});

	describe("when the VM boots fresh", () => {
		it("starts a view of the project with the requested masks", async () => {
			await viewForBoot(SANDBOX, REQUEST, false);
			assert.deepEqual(calls, [
				"start a view of /home/me/api masking .env, secrets",
			]);
		});

		describe("with a view a killed helper left running", () => {
			beforeEach(() => {
				running = viewWith([".env"], "old");
			});

			it("stops it before starting one with the masks asked for now", async () => {
				await viewForBoot(SANDBOX, REQUEST, false);
				assert.deepEqual(calls, [
					"stop the old view",
					"start a view of /home/me/api masking .env, secrets",
				]);
			});
		});
	});

	describe("when reattaching to a running VM", () => {
		describe("with its view still running", () => {
			beforeEach(() => {
				running = viewWith([".env"], "old");
			});

			it("adopts that view and starts none", async () => {
				const view = await viewForBoot(SANDBOX, REQUEST, true);
				assert.equal(view, running);
				assert.deepEqual(calls, []);
			});
		});

		describe("without its view", () => {
			it("refuses, saying how to restart the sandbox", async () => {
				await assert.rejects(viewForBoot(SANDBOX, REQUEST, true), {
					message:
						"the masking view this VM was started with is gone, so the guest has no project\n" +
						"  restart it: playpen stop && playpen start",
				});
			});
		});
	});
});
