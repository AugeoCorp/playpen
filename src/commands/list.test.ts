import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { FenceState } from "../network/fence.ts";

/** The instances Lima was asked to inspect, in order. */
const inspected: string[] = [];
/** The failure of the view each sandbox's dead helper left, if one failed. */
const failedViews = new Map<string, "exited" | "hung">();

mock.module("../lima/client.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		async get(name: string) {
			inspected.push(name);
			return { name, status: "Running" };
		},
	},
});

mock.module("../session/lifecycle.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		unwatchedViewFailure: async (sandbox: string) => {
			const failure = failedViews.get(sandbox);
			return failure === undefined ? undefined : { failure };
		},
	},
});

const { instanceStatus, netLabel } = await import("./list.ts");

const cases: Array<[FenceState | null, string]> = [
	["sealed", "sealed"],
	["sealed-no-egress", "no egress"],
	["sealed-no-gatekeeper", "no gate"],
	["unsealed", "OPEN"],
	["stopped", "-"],
	[null, "?"],
];

test("every fence state, and a fence status that could not be read, has its own NET label", () => {
	for (const [state, label] of cases) {
		assert.equal(netLabel(state), label);
	}
	const labels = new Set(cases.map(([, label]) => label));
	assert.equal(labels.size, cases.length);
});

test("a sandbox's status is Lima's, asked of its own instance alone", async () => {
	inspected.length = 0;
	failedViews.clear();
	assert.equal(await instanceStatus("api-ab12", "playpen-api-ab12"), "Running");
	assert.deepEqual(inspected, ["playpen-api-ab12"]);
});

test("a sandbox whose view hung with no helper reads as such, without asking Lima, which would block on it", async () => {
	inspected.length = 0;
	failedViews.set("api-ab12", "hung");
	assert.equal(
		await instanceStatus("api-ab12", "playpen-api-ab12"),
		"view hung",
	);
	assert.deepEqual(inspected, []);
});
