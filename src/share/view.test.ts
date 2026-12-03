import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	namesViewMount,
	readViewRecord,
	readViewRequest,
	viewPaths,
	writeViewRequest,
} from "./view.ts";

const SANDBOX = "project-0123abcd";

describe("view", () => {
	let root: string;
	const saved = process.env.XDG_DATA_HOME;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "playpen-view-"));
		process.env.XDG_DATA_HOME = root;
	});

	afterEach(async () => {
		process.env.XDG_DATA_HOME = saved;
		await rm(root, { recursive: true, force: true });
	});

	describe("namesViewMount()", () => {
		it("finds a share whose location is the view's mountpoint", () => {
			const limaYaml = `{"mounts": ${JSON.stringify([
				{ location: viewPaths(SANDBOX).mount, mountPoint: "/home/me/api" },
			])}}`;
			assert.equal(namesViewMount(limaYaml, SANDBOX), true);
		});

		it("finds a share in the spacing limactl edit re-emits, as after a memory change", () => {
			const limaYaml = `{"memory": "16GiB", "mounts": [{"location": ${JSON.stringify(viewPaths(SANDBOX).mount)}, "mountPoint": "/home/me/api", "writable": true}]}`;
			assert.equal(namesViewMount(limaYaml, SANDBOX), true);
		});

		it("finds none where a share's location only starts with the view's path", () => {
			const limaYaml = `{"mounts": [{"location": ${JSON.stringify(`${viewPaths(SANDBOX).mount}-2`)}, "writable": true}]}`;
			assert.equal(namesViewMount(limaYaml, SANDBOX), false);
		});

		it("finds none where the view's path is only a mountPoint", () => {
			const limaYaml = `{"mounts": ${JSON.stringify([
				{ location: "/home/me/api", mountPoint: viewPaths(SANDBOX).mount },
			])}}`;
			assert.equal(namesViewMount(limaYaml, SANDBOX), false);
		});
	});

	describe("readViewRecord()", () => {
		describe("without a record", () => {
			it("finds no view", async () => {
				assert.equal(await readViewRecord(SANDBOX), undefined);
			});
		});

		describe("with a record that is not JSON", () => {
			beforeEach(async () => {
				await mkdir(viewPaths(SANDBOX).dir, { recursive: true });
				await writeFile(viewPaths(SANDBOX).record, '{"pid": ');
			});

			it("refuses it as unreadable, naming the file, rather than finding no view", async () => {
				await assert.rejects(readViewRecord(SANDBOX), {
					name: "UnreadableRecord",
					message: `${viewPaths(SANDBOX).record}: Unexpected end of JSON input`,
				});
			});
		});

		describe("with a record of another shape", () => {
			beforeEach(async () => {
				await mkdir(viewPaths(SANDBOX).dir, { recursive: true });
				await writeFile(
					viewPaths(SANDBOX).record,
					'{"pid": 7, "start": "1", "boot": "b", "masked": [], "connection": "7"}',
				);
			});

			it("refuses it as unreadable, naming the file and the key, rather than finding no view", async () => {
				await assert.rejects(readViewRecord(SANDBOX), {
					name: "UnreadableRecord",
					message: `${viewPaths(SANDBOX).record}: \`connection\` Invalid input: expected number, received string`,
				});
			});
		});
	});

	describe("readViewRequest()", () => {
		describe("without a request", () => {
			it("asks for no view", async () => {
				assert.equal(await readViewRequest(SANDBOX), undefined);
			});
		});

		describe("with a request written by start", () => {
			beforeEach(async () => {
				await writeViewRequest(SANDBOX, {
					project: "/home/me/api",
					masked: [".env"],
				});
			});

			it("reads back the project and its masks", async () => {
				assert.deepEqual(await readViewRequest(SANDBOX), {
					project: "/home/me/api",
					masked: [".env"],
				});
			});

			it("asks for no view once start withdraws it", async () => {
				await writeViewRequest(SANDBOX, undefined);
				assert.equal(await readViewRequest(SANDBOX), undefined);
			});
		});

		describe("with a request that is not JSON", () => {
			beforeEach(async () => {
				await mkdir(viewPaths(SANDBOX).dir, { recursive: true });
				await writeFile(viewPaths(SANDBOX).request, '{"project": ');
			});

			it("refuses it, naming the file, rather than masking nothing", async () => {
				await assert.rejects(readViewRequest(SANDBOX), (err: Error) =>
					err.message.startsWith(`${viewPaths(SANDBOX).request}: `),
				);
			});
		});

		describe("with a request that cannot be read", () => {
			beforeEach(async () => {
				await mkdir(viewPaths(SANDBOX).request, { recursive: true });
			});

			it("refuses rather than asking for no view", async () => {
				await assert.rejects(readViewRequest(SANDBOX), { code: "EISDIR" });
			});
		});

		describe("with a request whose masks are not strings", () => {
			beforeEach(async () => {
				await mkdir(viewPaths(SANDBOX).dir, { recursive: true });
				await writeFile(
					viewPaths(SANDBOX).request,
					'{"project": "/home/me/api", "masked": [7]}',
				);
			});

			it("refuses it, naming the file and the key, rather than masking nothing", async () => {
				await assert.rejects(readViewRequest(SANDBOX), {
					message: `${viewPaths(SANDBOX).request}: \`masked[0]\` must be a string`,
				});
			});
		});
	});
});
