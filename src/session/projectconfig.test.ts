import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	LEGACY_IGNORE_FILE,
	loadProjectConfig,
	validateMasks,
	validateMounts,
	validateNetwork,
	validateSetup,
} from "./projectconfig.ts";

/**
 * The host must be able to import `.ts`, but this suite also runs on whatever
 * Node is inside a sandbox. The `.js` path exercises the same loader.
 */
const canImportTs = Boolean(
	(process.features as { typescript?: unknown }).typescript,
);

async function project(
	t: TestContext,
	files: Record<string, string> = {},
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "playpen-config-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	for (const [name, source] of Object.entries(files)) {
		await writeFile(join(dir, name), source, "utf8");
	}
	return dir;
}

test("keeps plain and nested relative paths", () => {
	const r = validateMasks(["node_modules", "packages/web/node_modules"]);
	assert.deepEqual(r.masked, ["node_modules", "packages/web/node_modules"]);
	assert.deepEqual(r.rejected, []);
});

test("rejects absolute paths, which are not project-relative", () => {
	const r = validateMasks(["/node_modules/"]);
	assert.deepEqual(r.masked, []);
	assert.deepEqual(r.rejected, ["/node_modules/"]);
});

test("rejects traversal out of the project", () => {
	const r = validateMasks(["../../etc", "a/../.."]);
	assert.deepEqual(r.masked, []);
	assert.deepEqual(r.rejected, ["../../etc", "a/../.."]);
});

test("rejects globs, which cannot be bind-mounted", () => {
	const r = validateMasks(["build/*"]);
	assert.deepEqual(r.masked, []);
	assert.deepEqual(r.rejected, ["build/*"]);
});

test("rejects empty entries and the project itself", () => {
	const r = validateMasks(["", "  ", ".", "./"]);
	assert.deepEqual(r.masked, []);
	assert.equal(r.rejected.length, 4);
});

test("rejects leading or trailing whitespace rather than trimming it, since it is part of the name it masks", () => {
	const r = validateMasks(["secret ", " .env", "\tsecrets\n", "node_modules"]);
	assert.deepEqual(r.masked, ["node_modules"]);
	assert.deepEqual(r.rejected, ["secret ", " .env", "\tsecrets\n"]);
});

test("rejects non-strings rather than coercing them", () => {
	const r = validateMasks([42, null, "node_modules"]);
	assert.deepEqual(r.masked, ["node_modules"]);
	assert.deepEqual(r.rejected, ["42", "null"]);
});

test("rejects an entry not in normal form rather than cleaning it", () => {
	const r = validateMasks([
		"./.env",
		"config/../.env",
		"config//.env",
		"target//",
		"node_modules",
	]);
	assert.deepEqual(r.masked, ["node_modules"]);
	assert.deepEqual(r.rejected, [
		"./.env",
		"config/../.env",
		"config//.env",
		"target//",
	]);
});

test("keeps a directory named with one trailing slash, as the path without it", () => {
	const r = validateMasks(["node_modules/", "packages/web/node_modules/"]);
	assert.deepEqual(r.masked, ["node_modules", "packages/web/node_modules"]);
	assert.deepEqual(r.rejected, []);
});

test("absent config yields no masks", async (t) => {
	const r = await loadProjectConfig(await project(t));
	assert.deepEqual(r.masked, []);
	assert.equal(r.error, undefined);
	assert.equal(r.legacyIgnore, false);
});

test("reads masked from a default export", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { masked: ["node_modules", "target"] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.masked, ["node_modules", "target"]);
	assert.equal(r.error, undefined);
});

test("validates entries coming out of the config", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { masked: ["node_modules", "../etc"] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.masked, ["node_modules"]);
	assert.deepEqual(r.rejected, ["../etc"]);
});

test("a config with no masked key is not an error", async (t) => {
	const dir = await project(t, { "playpen.config.js": "export default {};" });
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.masked, []);
	assert.equal(r.error, undefined);
});

test("reports a missing default export by the file's own name", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export const masked = ["node_modules"];',
	});
	const r = await loadProjectConfig(dir);
	assert.equal(r.error, "playpen.config.js has no default export");
	assert.deepEqual(r.masked, []);
});

test("reports a non-object default export instead of throwing", async (t) => {
	const dir = await project(t, { "playpen.config.js": "export default 42;" });
	const r = await loadProjectConfig(dir);
	assert.match(r.error ?? "", /must default-export an object/);
});

test("reports a default export that is a list rather than reading it as empty", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default ["node_modules"];',
	});
	const r = await loadProjectConfig(dir);
	assert.equal(r.error, "playpen.config.js must default-export an object");
	assert.deepEqual(r.masked, []);
});

test("reports a non-array masked instead of throwing", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { masked: "node_modules" };',
	});
	const r = await loadProjectConfig(dir);
	assert.equal(
		r.error,
		"playpen.config.js: `masked` must be an array of strings",
	);
});

test("a config that throws is reported, not propagated", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'throw new Error("boom");',
	});
	const r = await loadProjectConfig(dir);
	assert.match(r.error ?? "", /boom/);
	assert.deepEqual(r.masked, []);
});

test("prefers playpen.config.ts when both files exist", {
	skip: !canImportTs,
}, async (t) => {
	const dir = await project(t, {
		"playpen.config.ts": 'export default { masked: ["from-ts"] };',
		"playpen.config.js": 'export default { masked: ["from-js"] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.masked, ["from-ts"]);
});

test("flags a leftover .playpenignore without reading it", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { masked: ["node_modules"] };',
		[LEGACY_IGNORE_FILE]: "target\n",
	});
	const r = await loadProjectConfig(dir);
	assert.equal(r.legacyIgnore, true);
	assert.deepEqual(r.masked, ["node_modules"]);
});

test("loads a TypeScript config", { skip: !canImportTs }, async (t) => {
	const dir = await project(t, {
		"playpen.config.ts":
			'export default { masked: ["node_modules"] satisfies string[] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.masked, ["node_modules"]);
});

test("keeps setup commands in order, trimmed", () => {
	const r = validateSetup(["npm ci", "  npm run build  "]);
	assert.deepEqual(r.setup, ["npm ci", "npm run build"]);
	assert.deepEqual(r.rejected, []);
});

test("rejects empty and non-string setup entries", () => {
	const r = validateSetup(["", "   ", 42, null, "npm ci"]);
	assert.deepEqual(r.setup, ["npm ci"]);
	assert.deepEqual(r.rejected, ["", "   ", "42", "null"]);
});

test("reads setup from a default export", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { setup: ["npm ci"] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.setup, ["npm ci"]);
	assert.equal(r.error, undefined);
});

test("masked and setup are independent, so either alone is enough", async (t) => {
	const masksOnly = await loadProjectConfig(
		await project(t, {
			"playpen.config.js": 'export default { masked: ["node_modules"] };',
		}),
	);
	assert.deepEqual(masksOnly.masked, ["node_modules"]);
	assert.deepEqual(masksOnly.setup, []);

	const setupOnly = await loadProjectConfig(
		await project(t, {
			"playpen.config.js": 'export default { setup: ["npm ci"] };',
		}),
	);
	assert.deepEqual(setupOnly.masked, []);
	assert.deepEqual(setupOnly.setup, ["npm ci"]);
});

test("reports a non-array setup instead of throwing", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { setup: "npm ci" };',
	});
	const r = await loadProjectConfig(dir);
	assert.match(r.error ?? "", /`setup` must be an array/);
});

test("an invalid setup entry is dropped, not fatal", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { setup: ["npm ci", ""] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.setup, ["npm ci"]);
	assert.deepEqual(r.rejectedSetup, [""]);
	assert.equal(r.error, undefined);
});

test("keeps mount paths as written, trimmed, whatever form they take", () => {
	const r = validateMounts(["../shared-lib", " ~/notes ", "/opt/data"]);
	assert.deepEqual(r.mounts, ["../shared-lib", "~/notes", "/opt/data"]);
	assert.deepEqual(r.rejected, []);
});

test("names a mount path once, however often it is listed", () => {
	assert.deepEqual(validateMounts(["../lib", "../lib"]).mounts, ["../lib"]);
});

test("rejects empty, glob and non-string mount entries", () => {
	const r = validateMounts(["", "  ", "../*", 42, "../lib"]);
	assert.deepEqual(r.mounts, ["../lib"]);
	assert.deepEqual(r.rejected, ["", "  ", "../*", "42"]);
});

test("reads mounts from a default export", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { mounts: ["../shared-lib"] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.mounts, ["../shared-lib"]);
	assert.equal(r.error, undefined);
});

test("reports a non-array mounts instead of throwing", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { mounts: "../shared-lib" };',
	});
	const r = await loadProjectConfig(dir);
	assert.match(r.error ?? "", /`mounts` must be an array/);
});

test("allows a hostname on its own or with a port", () => {
	const r = validateNetwork({
		allow: ["api.example.com", "registry.npmjs.org:443"],
	});
	assert.deepEqual(r.allow, ["api.example.com", "registry.npmjs.org:443"]);
	assert.deepEqual(r.rejected, []);
});

test("allows an IPv4 address with a port, the one address form a project can name", () => {
	const r = validateNetwork({
		allow: ["93.184.216.34:443", "192.168.1.50:5432"],
	});
	assert.deepEqual(r.allow, ["93.184.216.34:443", "192.168.1.50:5432"]);
	assert.deepEqual(r.rejected, []);
});

test("rejects an IPv4 address with no port, which would open every service at it", () => {
	const r = validateNetwork({ allow: ["93.184.216.34", "192.168.1.50"] });
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, ["93.184.216.34", "192.168.1.50"]);
});

test("rejects an address on this machine, however it is spelled", () => {
	const r = validateNetwork({
		allow: ["0.0.0.0:22", "127.0.0.2:80", "169.254.169.254:80"],
	});
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, [
		"0.0.0.0:22",
		"127.0.0.2:80",
		"169.254.169.254:80",
	]);
});

test("allows localhost only with a port, never all of its ports at once", () => {
	const r = validateNetwork({ allow: ["localhost:3000", "localhost"] });
	assert.deepEqual(r.allow, ["localhost:3000"]);
	assert.deepEqual(r.rejected, ["localhost"]);
});

test("rejects a wildcard, since a listed name already covers its subdomains", () => {
	const r = validateNetwork({ allow: ["*.example.com", "exa*ple.com", "*"] });
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, ["*.example.com", "exa*ple.com", "*"]);
});

test("rejects a URL, which is a destination rather than a name to match", () => {
	const r = validateNetwork({
		allow: ["https://example.com", "example.com/v1"],
	});
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, ["https://example.com", "example.com/v1"]);
});

test("rejects an entry with a space inside it", () => {
	const r = validateNetwork({ allow: ["exa mple.com", "a.com b.com"] });
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, ["exa mple.com", "a.com b.com"]);
});

test("rejects empty entries and anything that is not a string", () => {
	const r = validateNetwork({ allow: ["", "   ", 42, null] });
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, ["", "   ", "42", "null"]);
});

test("rejects a name with no dot in it", () => {
	const r = validateNetwork({ allow: ["example", "intranet"] });
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, ["example", "intranet"]);
});

test("rejects a name with an empty label or a label edged by a hyphen", () => {
	const r = validateNetwork({
		allow: [".example.com", "-bad.example.com", "bad-.com"],
	});
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, [
		".example.com",
		"-bad.example.com",
		"bad-.com",
	]);
});

test("keeps a name with a trailing dot, as the one name it also is when matched", () => {
	const r = validateNetwork({ allow: ["example.com.", "example.com"] });
	assert.deepEqual(r.allow, ["example.com"]);
	assert.deepEqual(r.rejected, []);
});

test("rejects a name longer than 253 characters", () => {
	const tooLong = `${"a".repeat(250)}.example.com`;
	const r = validateNetwork({ allow: [tooLong] });
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, [tooLong]);
});

test("rejects a port that is not a number from 1 to 65535", () => {
	const r = validateNetwork({
		allow: ["example.com:0", "example.com:65536", "example.com:http"],
	});
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, [
		"example.com:0",
		"example.com:65536",
		"example.com:http",
	]);
});

test("rejects IPv6 addresses, which are not supported yet", () => {
	const r = validateNetwork({
		allow: ["::1", "2001:db8::1", "[2001:db8::1]:443"],
	});
	assert.deepEqual(r.allow, []);
	assert.deepEqual(r.rejected, ["::1", "2001:db8::1", "[2001:db8::1]:443"]);
});

test("collapses repeats after trimming and lowercasing, keeping the first", () => {
	const r = validateNetwork({
		allow: ["Example.com", "  example.com  ", "api.example.com", "EXAMPLE.COM"],
	});
	assert.deepEqual(r.allow, ["example.com", "api.example.com"]);
	assert.deepEqual(r.rejected, []);
});

test("blocking is enforced when the config does not ask for anything else", () => {
	assert.equal(validateNetwork({ allow: ["example.com"] }).mode, "enforce");
});

test("log mode is kept, so a project can be watched without being blocked", () => {
	assert.equal(validateNetwork({ allow: [], mode: "log" }).mode, "log");
});

test("reads network from a default export", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { network: { allow: ["example.com"], mode: "log" } };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.network.allow, ["example.com"]);
	assert.equal(r.network.mode, "log");
	assert.equal(r.error, undefined);
});

test("a config with no network key allows nothing and still enforces", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { masked: ["node_modules"] };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.network.allow, []);
	assert.equal(r.network.mode, "enforce");
	assert.deepEqual(r.rejectedNetwork, []);
	assert.equal(r.error, undefined);
});

test("an invalid network entry is dropped, not fatal", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { network: { allow: ["example.com", "*.example.com"] } };',
	});
	const r = await loadProjectConfig(dir);
	assert.deepEqual(r.network.allow, ["example.com"]);
	assert.deepEqual(r.rejectedNetwork, ["*.example.com"]);
	assert.equal(r.error, undefined);
});

test("reports a non-array network.allow instead of throwing", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { network: { allow: "example.com" } };',
	});
	const r = await loadProjectConfig(dir);
	assert.match(r.error ?? "", /`network\.allow` must be an array/);
	assert.deepEqual(r.network.allow, []);
});

test("a project's memory is loaded as a number of GiB", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": "export default { memory: 16 };",
	});
	assert.equal((await loadProjectConfig(dir)).memory, 16);
});

test("a project that names no memory loads with none", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { masked: ["node_modules"] };',
	});
	assert.equal((await loadProjectConfig(dir)).memory, undefined);
});

test("a memory that is not a whole number of GiB above zero is an error, not a silent fall back to the default", async (t) => {
	const written = ['"16GiB"', "1.5", "0", "-8"];
	const loaded = await Promise.all(
		written.map(async (memory) =>
			loadProjectConfig(
				await project(t, {
					"playpen.config.js": `export default { memory: ${memory} };`,
				}),
			),
		),
	);
	loaded.forEach((r, index) => {
		assert.match(
			r.error ?? "",
			/`memory` must be a whole number of GiB, like 16/,
			`memory: ${written[index]} was accepted`,
		);
		assert.equal(r.memory, undefined);
	});
});

test("an unknown mode is an error, not a silent fall back to enforcing", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { network: { allow: ["example.com"], mode: "warn" } };',
	});
	const r = await loadProjectConfig(dir);
	assert.match(r.error ?? "", /`network\.mode` must be "enforce" or "log"/);
	assert.deepEqual(r.network.allow, []);
});

test("reports a network key that is not an object", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": 'export default { network: ["example.com"] };',
	});
	const r = await loadProjectConfig(dir);
	assert.equal(r.error, "playpen.config.js: `network` must be an object");
});

test("a port is a number for the same port on both sides, or { host, guest } to move it", () => {
	const r = validateNetwork({ ports: [1234, { host: 5000, guest: 4321 }] });
	assert.equal(r.error, undefined);
	assert.deepEqual(r.ports, [
		{ host: 1234, guest: 1234 },
		{ host: 5000, guest: 4321 },
	]);
});

test("no ports key forwards nothing", () => {
	assert.deepEqual(validateNetwork({ allow: ["example.com"] }).ports, []);
});

/** What validation says about a `ports` value, or "no error". */
function portsError(ports: unknown): string {
	return validateNetwork({ ports }).error ?? "no error";
}

test("a port outside 1 to 65535, or not a whole number, fails the load", () => {
	const bad =
		/`network\.ports\[0\]` must be a port number or \{ host, guest \}/;
	assert.match(portsError([0]), bad);
	assert.match(portsError([65536]), bad);
	assert.match(portsError([80.5]), bad);
	assert.match(portsError([{ host: 1234, guest: 70000 }]), bad);
	assert.match(portsError([{ host: -1, guest: 4321 }]), bad);
});

test("a ports entry of the wrong shape fails the load rather than being dropped", () => {
	const bad =
		/`network\.ports\[0\]` must be a port number or \{ host, guest \}/;
	assert.match(portsError(["1234"]), bad);
	assert.match(portsError([null]), bad);
	assert.match(portsError([{ host: 1234 }]), bad);
	assert.match(portsError([{ host: "1234", guest: 1234 }]), bad);
	assert.match(portsError(1234), /`network\.ports` must be an array/);
});

test("the error names which ports entry is wrong", async (t) => {
	const dir = await project(t, {
		"playpen.config.js": "export default { network: { ports: [1234, 0] } };",
	});
	const r = await loadProjectConfig(dir);
	assert.equal(
		r.error,
		"playpen.config.js: `network.ports[1]` must be a port number or { host, guest }, each from 1 to 65535",
	);
});

test("a bad ports entry forwards nothing and allows nothing", () => {
	const r = validateNetwork({ allow: ["example.com"], ports: [1234, 0] });
	assert.deepEqual(r.ports, []);
	assert.deepEqual(r.allow, []);
});

test("two entries for the same guest port fail the load, whatever host ports they name", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			"export default { network: { ports: [4321, { host: 5000, guest: 4321 }] } };",
	});
	const r = await loadProjectConfig(dir);
	assert.equal(
		r.error,
		"playpen.config.js: `network.ports` names guest port 4321 twice",
	);
	assert.deepEqual(r.network.ports, []);
});

test("one host port may appear at two guest ports", () => {
	const r = validateNetwork({ ports: [1234, { host: 1234, guest: 4321 }] });
	assert.equal(r.error, undefined);
	assert.deepEqual(r.ports, [
		{ host: 1234, guest: 1234 },
		{ host: 1234, guest: 4321 },
	]);
});

test("reads ports from a default export", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			"export default { network: { ports: [{ host: 5000, guest: 4321 }] } };",
	});
	const r = await loadProjectConfig(dir);
	assert.equal(r.error, undefined);
	assert.deepEqual(r.network.ports, [{ host: 5000, guest: 4321 }]);
});

test("a bad port fails the whole load, the way an unknown mode does", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { network: { allow: ["example.com"], ports: [99999] } };',
	});
	const r = await loadProjectConfig(dir);
	assert.match(r.error ?? "", /playpen\.config\.js: `network\.ports\[0\]`/);
	assert.deepEqual(r.network, {
		allow: [],
		mode: "enforce",
		ports: [],
		secrets: [],
	});
});

test("a secret is an environment variable name and the hosts it may be used on", () => {
	const r = validateNetwork({
		secrets: [
			{ env: "GH_TOKEN", hosts: ["api.github.com", "github.com"] },
			{ env: "_NPM_TOKEN2", hosts: ["registry.example.com"] },
		],
	});
	assert.equal(r.error, undefined);
	assert.deepEqual(r.secrets, [
		{ env: "GH_TOKEN", hosts: ["api.github.com", "github.com"] },
		{ env: "_NPM_TOKEN2", hosts: ["registry.example.com"] },
	]);
});

test("no secrets key names no secrets", () => {
	assert.deepEqual(validateNetwork({ allow: ["example.com"] }).secrets, []);
});

test("a secret's host is stored the way an allow entry is: lower case, no trailing dot", () => {
	const r = validateNetwork({
		secrets: [{ env: "GH_TOKEN", hosts: ["API.GitHub.com."] }],
	});
	assert.deepEqual(r.secrets, [{ env: "GH_TOKEN", hosts: ["api.github.com"] }]);
});

/** What validation says about a `secrets` value, or "no error". */
function secretsError(secrets: unknown): string {
	return validateNetwork({ secrets }).error ?? "no error";
}

test("an env that is not an upper-case variable name fails the load", () => {
	const bad =
		/`network\.secrets\[0\]\.env` must be an environment variable name like GH_TOKEN/;
	const withEnv = (env: unknown) =>
		secretsError([{ env, hosts: ["github.com"] }]);
	assert.match(withEnv("gh_token"), bad);
	assert.match(withEnv("1TOKEN"), bad);
	assert.match(withEnv("GH-TOKEN"), bad);
	assert.match(withEnv("GH TOKEN"), bad);
	assert.match(withEnv("$GH"), bad);
	assert.match(withEnv(""), bad);
	assert.match(secretsError([{ hosts: ["github.com"] }]), bad);
	assert.match(secretsError([{ env: 7, hosts: ["github.com"] }]), bad);
});

test("an env that playpen itself uses fails the load, naming it", () => {
	assert.equal(
		secretsError([{ env: "PATH", hosts: ["github.com"] }]),
		"`network.secrets[0].env` is PATH, which playpen itself uses, so it cannot be a secret",
	);
});

test("an env starting PLAYPEN_ fails the load, since playpen reads those itself", () => {
	assert.equal(
		secretsError([{ env: "PLAYPEN_TOKEN", hosts: ["github.com"] }]),
		"`network.secrets[0].env` is PLAYPEN_TOKEN, which playpen itself uses, so it cannot be a secret",
	);
});

test("an entry with no hosts fails the load", () => {
	assert.match(
		secretsError([{ env: "GH_TOKEN", hosts: [] }]),
		/`network\.secrets\[0\]\.hosts` must name at least one host/,
	);
	assert.match(
		secretsError([{ env: "GH_TOKEN" }]),
		/`network\.secrets\[0\]\.hosts` must be an array of hostnames/,
	);
});

test("a host with a port fails the load, and the message names which host", () => {
	assert.equal(
		secretsError([
			{ env: "A_TOKEN", hosts: ["github.com"] },
			{ env: "B_TOKEN", hosts: ["github.com", "api.github.com:443"] },
		]),
		"`network.secrets[1].hosts[1]` must be a hostname, without a port and not an address",
	);
});

test("a host that is not a plain hostname fails the load", () => {
	const bad =
		"`network.secrets[0].hosts[0]` must be a hostname, without a port and not an address";
	const withHost = (host: unknown) =>
		secretsError([{ env: "GH_TOKEN", hosts: [host] }]);
	assert.equal(withHost("localhost:8080"), bad, "a port");
	assert.equal(withHost("93.184.216.34"), bad, "an address");
	assert.equal(withHost("192.168.1.5:8080"), bad, "an address with a port");
	assert.equal(withHost("1.2.3.4."), bad, "an address with a trailing dot");
	assert.equal(withHost("*.github.com"), bad, "a wildcard");
	assert.equal(withHost("https://github.com"), bad, "a URL");
	assert.equal(withHost("github"), bad, "a single label");
	assert.equal(withHost(""), bad, "an empty string");
	assert.equal(withHost(443), bad, "a number");
});

test("the fence's own names are not secret hosts: they stand for this machine", () => {
	const bad =
		"`network.secrets[0].hosts[0]` must be a hostname, without a port and not an address";
	const withHost = (host: string) =>
		secretsError([{ env: "GH_TOKEN", hosts: [host] }]);
	assert.equal(withHost("host.playpen.internal"), bad, "the host alias");
	assert.equal(withHost("probe.playpen.internal"), bad, "the probe name");
	assert.equal(
		withHost("anything.playpen.internal"),
		bad,
		"any other name under the domain",
	);
});

test("a secret entry carrying a value is refused, not silently stripped of it", () => {
	const r = validateNetwork({
		secrets: [{ env: "GH_TOKEN", hosts: ["api.github.com"], value: "ghp_x" }],
	});
	assert.equal(
		r.error,
		"`network.secrets[0]` must be { env, hosts } and nothing else; a value never goes in this file",
	);
	assert.deepEqual(r.secrets, []);
});

test("a secrets value that is not an array of entries fails the load", () => {
	assert.match(secretsError("GH_TOKEN"), /`network\.secrets` must be an array/);
	assert.match(
		secretsError(["GH_TOKEN"]),
		/`network\.secrets\[0\]` must be \{ env, hosts \}/,
	);
	assert.match(secretsError([null]), /`network\.secrets\[0\]` must be/);
});

test("a bad secret is never dropped: it fails the load, and the rest of the network is not applied", () => {
	const r = validateNetwork({
		allow: ["example.com"],
		secrets: [
			{ env: "GH_TOKEN", hosts: ["github.com"] },
			{ env: "bad", hosts: ["github.com"] },
		],
	});
	assert.match(r.error ?? "", /`network\.secrets\[1\]\.env`/);
	assert.deepEqual(r.secrets, []);
	assert.deepEqual(r.allow, []);
});

test("reads secrets from a default export", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { network: { secrets: [{ env: "GH_TOKEN", hosts: ["github.com"] }] } };',
	});
	const r = await loadProjectConfig(dir);
	assert.equal(r.error, undefined);
	assert.deepEqual(r.network.secrets, [
		{ env: "GH_TOKEN", hosts: ["github.com"] },
	]);
});

test("a bad secret in the file fails the whole load with the file's name", async (t) => {
	const dir = await project(t, {
		"playpen.config.js":
			'export default { network: { secrets: [{ env: "GH_TOKEN", hosts: [] }] } };',
	});
	const r = await loadProjectConfig(dir);
	assert.equal(
		r.error,
		"playpen.config.js: `network.secrets[0].hosts` must name at least one host",
	);
	assert.deepEqual(r.network.secrets, []);
});
