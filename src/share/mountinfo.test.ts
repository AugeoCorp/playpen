import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mountIn } from "./mountinfo.ts";

const MOUNTINFO = [
	"22 27 0:21 / /proc rw,relatime - proc proc rw",
	"40 27 0:45 / /data/share/project-0123abcd/mount rw,nosuid,nodev - fuse.fuseview fuseview rw,user_id=1000",
	"41 27 0:46 / /home/me/my\\040data/mount rw - fuse.fuseview fuseview rw",
	"",
].join("\n");

describe("mountinfo", () => {
	describe("mountIn()", () => {
		it("finds the device minor of what is mounted at a path", () => {
			assert.deepEqual(
				mountIn(MOUNTINFO, "/data/share/project-0123abcd/mount"),
				{ minor: 45 },
			);
		});

		it("reads a mountpoint whose spaces are escaped", () => {
			assert.deepEqual(mountIn(MOUNTINFO, "/home/me/my data/mount"), {
				minor: 46,
			});
		});

		it("finds nothing at a path with no mount", () => {
			assert.equal(mountIn(MOUNTINFO, "/data/share"), undefined);
		});

		describe("with two mounts at the same path", () => {
			it("finds the later one, which covers the earlier", () => {
				const stacked = `${MOUNTINFO}50 40 0:52 / /data/share/project-0123abcd/mount rw - fuse.fuseview fuseview rw\n`;
				assert.deepEqual(
					mountIn(stacked, "/data/share/project-0123abcd/mount"),
					{ minor: 52 },
				);
			});
		});
	});
});
