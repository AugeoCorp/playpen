import type { View, ViewControl } from "./view.ts";

const UNSUPPORTED =
	"masked paths are not supported on macOS yet; remove `masked` from the config to start";

/** Refuses, so `start` stops before it deletes a sandbox it means to rebuild. */
export async function prepareView(): Promise<void> {
	throw new Error(UNSUPPORTED);
}

/** Where a macOS view goes; until then, a masked project does not start. */
export async function startView(): Promise<View> {
	throw new Error(UNSUPPORTED);
}

/** Nothing on macOS mounts a view, so none is ever running. */
export async function liveView(): Promise<View | undefined> {
	return undefined;
}

/** Nothing on macOS mounts a view, so none is ever left mounted. */
export async function mountedView(): Promise<View | undefined> {
	return undefined;
}

/** Nothing on macOS mounts a view, so none is ever found. */
export async function unrecordedView(): Promise<ViewControl | undefined> {
	return undefined;
}
