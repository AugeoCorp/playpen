import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { SecretGrant } from "../network/policy.ts";
import {
	placeholderProfile,
	readEnvFiles,
	takeSecretValues,
} from "./secrets.ts";

const GH: SecretGrant = { env: "GH_TOKEN", hosts: ["api.github.com"] };
const NPM: SecretGrant = { env: "NPM_TOKEN", hosts: ["registry.npmjs.org"] };

test("each granted variable's value is taken, by name", () => {
	const env = { GH_TOKEN: "ghp_a", NPM_TOKEN: "npm_b", HOME: "/home/me" };
	assert.deepEqual(takeSecretValues([GH, NPM], env, new Map()), [
		{ env: "GH_TOKEN", value: "ghp_a" },
		{ env: "NPM_TOKEN", value: "npm_b" },
	]);
});

test("a taken variable is gone from the environment, and the rest stay", () => {
	const env = { GH_TOKEN: "ghp_a", HOME: "/home/me" };
	takeSecretValues([GH], env, new Map());
	assert.deepEqual(env, { HOME: "/home/me" });
});

test("a variable unset or empty everywhere is refused, naming every one, and the rest are still taken", () => {
	const env = { GH_TOKEN: "", NPM_TOKEN: "npm_b" };
	assert.throws(
		() =>
			takeSecretValues(
				[GH, { env: "CARGO_TOKEN", hosts: ["crates.io"] }, NPM],
				env,
				new Map([["GH_TOKEN", { value: "", file: ".env" }]]),
			),
		{
			message:
				"network.secrets needs GH_TOKEN, CARGO_TOKEN set in your environment, .env.local or .env",
		},
	);
	assert.deepEqual(env, {});
});

test("a variable unset or empty in the environment is read from the env files", () => {
	const env = { GH_TOKEN: "" };
	assert.deepEqual(
		takeSecretValues(
			[GH, NPM],
			env,
			new Map([
				["GH_TOKEN", { value: "ghp_file", file: ".env" }],
				["NPM_TOKEN", { value: "npm_file", file: ".env.local" }],
			]),
		),
		[
			{ env: "GH_TOKEN", value: "ghp_file" },
			{ env: "NPM_TOKEN", value: "npm_file" },
		],
	);
});

test("the environment wins over the env files", () => {
	const env = { GH_TOKEN: "ghp_environment" };
	assert.deepEqual(
		takeSecretValues(
			[GH],
			env,
			new Map([["GH_TOKEN", { value: "ghp_file", file: ".env" }]]),
		),
		[{ env: "GH_TOKEN", value: "ghp_environment" }],
	);
});

test("a variable named by two grants is held once", () => {
	const env = { GH_TOKEN: "ghp_a" };
	assert.deepEqual(
		takeSecretValues(
			[GH, { env: "GH_TOKEN", hosts: ["github.com"] }],
			env,
			new Map(),
		),
		[{ env: "GH_TOKEN", value: "ghp_a" }],
	);
});

test("a value that cannot go in a request header is refused, naming the variable and not the value", () => {
	const env = { GH_TOKEN: "ghp_a\nghp_b" };
	assert.throws(
		() => takeSecretValues([GH], env, new Map()),
		(error: Error) => {
			assert.match(error.message, /GH_TOKEN holds a character/);
			assert.equal(error.message.includes("ghp_"), false);
			return true;
		},
	);
});

test("a shell that sources the profile holds each secret's placeholder", () => {
	const shell = spawnSync(
		"sh",
		["-c", 'eval "$(cat)"; printf "%s %s" "$GH_TOKEN" "$NPM_TOKEN"'],
		{ input: placeholderProfile([GH, NPM, GH]), encoding: "utf8" },
	);
	assert.equal(
		shell.stdout,
		"playpen-secret-gh-token playpen-secret-npm-token",
	);
});

test("every granted variable is taken before any value is refused", () => {
	const env = { GH_TOKEN: "ghp_a\nghp_b", NPM_TOKEN: "npm_b" };
	assert.throws(() => takeSecretValues([GH, NPM], env, new Map()));
	assert.deepEqual(env, {});
});

async function project(
	t: TestContext,
	files: Record<string, string>,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "playpen-secrets-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await Promise.all(
		Object.entries(files).map(([name, content]) =>
			writeFile(join(dir, name), content),
		),
	);
	return dir;
}

test("a project's .env is read", async (t) => {
	const dir = await project(t, { ".env": "GH_TOKEN=ghp_a\n" });
	assert.deepEqual(
		await readEnvFiles(dir, [GH], {}),
		new Map([["GH_TOKEN", { value: "ghp_a", file: ".env" }]]),
	);
});

test("a variable in .env.local wins over the same one in .env, and the rest of .env is kept", async (t) => {
	const dir = await project(t, {
		".env": "GH_TOKEN=ghp_shared\nNPM_TOKEN=npm_shared\n",
		".env.local": "GH_TOKEN=ghp_mine\n",
	});
	assert.deepEqual(
		await readEnvFiles(dir, [GH, NPM], {}),
		new Map([
			["GH_TOKEN", { value: "ghp_mine", file: ".env.local" }],
			["NPM_TOKEN", { value: "npm_shared", file: ".env" }],
		]),
	);
});

test("a variable the environment sets is not taken from the files", async (t) => {
	const dir = await project(t, {
		".env": "GH_TOKEN=ghp_file\nNPM_TOKEN=npm_file\n",
	});
	assert.deepEqual(
		await readEnvFiles(dir, [GH, NPM], { GH_TOKEN: "ghp_environment" }),
		new Map([["NPM_TOKEN", { value: "npm_file", file: ".env" }]]),
	);
});

test("a variable no grant names is not taken from the files", async (t) => {
	const dir = await project(t, {
		".env": "GH_TOKEN=ghp_a\nDATABASE_URL=postgres://\n",
	});
	assert.deepEqual(
		await readEnvFiles(dir, [GH], {}),
		new Map([["GH_TOKEN", { value: "ghp_a", file: ".env" }]]),
	);
});

test("a project with neither file sets nothing", async (t) => {
	const dir = await project(t, {});
	assert.deepEqual(await readEnvFiles(dir, [GH], {}), new Map());
});

/** A project whose .env is a link to a file that sets GH_TOKEN. */
async function linkedEnv(t: TestContext): Promise<string> {
	const dir = await project(t, { elsewhere: "GH_TOKEN=ghp_a\n" });
	await symlink(join(dir, "elsewhere"), join(dir, ".env"));
	return dir;
}

test("a .env that is a link is skipped, saying so, even when it leads to a file with the variable in it", async (t) => {
	const dir = await linkedEnv(t);
	const said = t.mock.method(console, "error", () => {});
	assert.deepEqual(await readEnvFiles(dir, [GH], {}), new Map());
	assert.deepEqual(
		said.mock.calls.map((call) => call.arguments[0]),
		[
			`warning: not reading ${join(dir, ".env")} for network.secrets: it is not a regular file`,
		],
	);
});

test("neither file is opened when every granted variable is set", async (t) => {
	const dir = await linkedEnv(t);
	const said = t.mock.method(console, "error", () => {});
	assert.deepEqual(
		await readEnvFiles(dir, [GH], { GH_TOKEN: "ghp_environment" }),
		new Map(),
	);
	assert.deepEqual(said.mock.calls, []);
});

test("neither file is opened for a project with no secrets", async (t) => {
	const dir = await linkedEnv(t);
	const said = t.mock.method(console, "error", () => {});
	assert.deepEqual(await readEnvFiles(dir, [], {}), new Map());
	assert.deepEqual(said.mock.calls, []);
});

test("a .env.local that is a directory is skipped, saying so", async (t) => {
	const dir = await project(t, {});
	await mkdir(join(dir, ".env.local"));
	const said = t.mock.method(console, "error", () => {});
	assert.deepEqual(await readEnvFiles(dir, [GH], {}), new Map());
	assert.deepEqual(
		said.mock.calls.map((call) => call.arguments[0]),
		[
			`warning: not reading ${join(dir, ".env.local")} for network.secrets: it is not a regular file`,
		],
	);
});

test("a .env that is a fifo is skipped without waiting for a writer", async (t) => {
	const dir = await project(t, {});
	spawnSync("mkfifo", [join(dir, ".env")]);
	const said = t.mock.method(console, "error", () => {});
	assert.deepEqual(await readEnvFiles(dir, [GH], {}), new Map());
	assert.deepEqual(
		said.mock.calls.map((call) => call.arguments[0]),
		[
			`warning: not reading ${join(dir, ".env")} for network.secrets: it is not a regular file`,
		],
	);
});
