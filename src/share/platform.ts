import * as linux from "./fuseview.ts";
import * as macos from "./macos.ts";
import type { Share } from "./view.ts";

const share: Share = process.platform === "darwin" ? macos : linux;

export const { startView, liveView } = share;
