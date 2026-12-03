import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { liveView, mountedView, prepareView, startView } from "./macos.ts";

describe("macos", () => {
	describe("prepareView()", () => {
		it("refuses, so a rebuild stops before the old sandbox is deleted", async () => {
			await assert.rejects(prepareView(), {
				message:
					"masked paths are not supported on macOS yet; remove `masked` from the config to start",
			});
		});
	});

	describe("startView()", () => {
		it("refuses, saying how to start without masks", async () => {
			await assert.rejects(startView(), {
				message:
					"masked paths are not supported on macOS yet; remove `masked` from the config to start",
			});
		});
	});

	describe("liveView()", () => {
		it("finds none", async () => {
			assert.equal(await liveView(), undefined);
		});
	});

	describe("mountedView()", () => {
		it("finds none", async () => {
			assert.equal(await mountedView(), undefined);
		});
	});
});
