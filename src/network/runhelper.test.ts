import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { viewPaths, writeViewRequest } from "../share/view.ts";
import type { HelperRecord } from "./fence.ts";

/** What `liveHelper` read while the view was being mounted. */
let recordWhileMounting: HelperRecord | null | undefined;

mock.module("../share/platform.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		liveView: async () => undefined,
		async startView() {
			recordWhileMounting = await fence.liveHelper(SANDBOX);
			throw new Error("fuseview exited 1 before the view was mounted");
		},
	},
});

const fence = await import("./fence.ts");
const { runHelper } = await import("./helper.ts");

const SANDBOX = "project-0123abcd";
const INSTANCE = "playpen-project-0123abcd";
const PROJECT = "/home/me/api";

describe("runHelper()", () => {
	let root: string;
	const saved = { xdg: process.env.XDG_DATA_HOME, lima: process.env.LIMA_HOME };

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "playpen-runhelper-"));
		process.env.XDG_DATA_HOME = join(root, "data");
		process.env.LIMA_HOME = join(root, "lima");
		recordWhileMounting = undefined;
		mock.method(console, "error", () => {});
		await fence.writePolicy(SANDBOX, {
			allow: [],
			mode: "enforce",
			ports: [],
			secrets: [],
		});
		await writeViewRequest(SANDBOX, { project: PROJECT, masked: [".env"] });
		await mkdir(join(root, "lima", INSTANCE), { recursive: true });
		await writeFile(
			join(root, "lima", INSTANCE, "lima.yaml"),
			`{"mounts": ${JSON.stringify([
				{
					location: viewPaths(SANDBOX).mount,
					mountPoint: PROJECT,
					writable: true,
				},
			])}}\n`,
		);
	});

	afterEach(async () => {
		mock.restoreAll();
		process.env.XDG_DATA_HOME = saved.xdg;
		process.env.LIMA_HOME = saved.lima;
		await rm(root, { recursive: true, force: true });
	});

	describe("booting a masked sandbox whose view fails to mount", () => {
		let code: number;

		beforeEach(async () => {
			code = await runHelper(SANDBOX, INSTANCE);
		});

		it("is already recorded, not ready, while it mounts the view, so a second start waits for it", () => {
			assert.equal(recordWhileMounting?.pid, process.pid);
			assert.equal(recordWhileMounting?.ready, false);
		});

		it("exits non-zero and leaves no record behind", async () => {
			assert.equal(code, 1);
			assert.equal(await fence.liveHelper(SANDBOX), undefined);
		});
	});
});
