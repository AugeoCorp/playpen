import type { View } from "./view.ts";

/** Nothing to ready: `startView` refuses. */
export async function prepareView(): Promise<void> {}

/** Where a macOS view goes; until then, a masked project does not start. */
export async function startView(): Promise<View> {
	throw new Error(
		"masked paths are not supported on macOS yet; remove `masked` from the config to start",
	);
}

/** Nothing on macOS mounts a view, so none is ever running. */
export async function liveView(): Promise<View | undefined> {
	return undefined;
}
