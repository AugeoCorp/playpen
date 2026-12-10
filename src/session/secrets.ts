import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { validateHeaderValue } from "node:http";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { HeldSecret } from "../network/fence.ts";
import {
	placeholderFor,
	type SecretGrant,
	secretNames,
} from "../network/policy.ts";

/** Run as root in the guest with `placeholderProfile` on stdin. */
export const PROFILE_SCRIPT = "cat > /etc/profile.d/playpen-secrets.sh";

/**
 * Takes each granted variable's value out of `env`, every one before any is
 * checked, so no child spawned afterwards inherits it, even after a refusal.
 */
export function takeSecretValues(
	grants: readonly SecretGrant[],
	env: NodeJS.ProcessEnv,
	envFiles: EnvFiles,
): HeldSecret[] {
	const names = secretNames(grants);
	const held = names.map((name) => ({
		env: name,
		value: env[name] || envFiles.get(name)?.value || "",
	}));
	names.forEach((name) => {
		delete env[name];
	});
	const missing = held
		.filter((secret) => secret.value === "")
		.map((secret) => secret.env);
	if (missing.length > 0) {
		throw new Error(
			`network.secrets needs ${missing.join(", ")} set in your environment, ${ENV_FILES.toReversed().join(" or ")}`,
		);
	}
	held.forEach((secret) => {
		assertFitsHeader(secret.env, secret.value);
	});
	return held;
}

/** A later file wins: `.env.local` is this machine's own, `.env` is shared. */
const ENV_FILES = [".env", ".env.local"] as const;

type EnvFileName = (typeof ENV_FILES)[number];

/** Each variable taken from an env file, and the file it was taken from. */
export type EnvFiles = Map<string, { value: string; file: EnvFileName }>;

/**
 * The env files' values for the granted variables `env` leaves unset or
 * empty. Neither file is opened when there are none.
 */
export async function readEnvFiles(
	project: string,
	grants: readonly SecretGrant[],
	env: NodeJS.ProcessEnv,
): Promise<EnvFiles> {
	const unset = secretNames(grants).filter((name) => !env[name]);
	const taken: EnvFiles = new Map();
	if (unset.length === 0) return taken;
	const read = await Promise.all(
		ENV_FILES.map(async (file) => ({
			file,
			values: await readEnvFile(join(project, file)),
		})),
	);
	read.forEach(({ file, values }) => {
		unset.forEach((name) => {
			const value = values[name];
			if (value !== undefined) taken.set(name, { value, file });
		});
	});
	return taken;
}

/**
 * The guest can write to the project directory, so only a regular file is
 * read: a link there could point this read at any file on the host. Opened
 * without following one, and without waiting on a fifo, then checked through
 * the handle so the file read is the file checked. Anything else is skipped
 * with a line saying so, which explains a refusal for a variable it might have
 * held.
 */
async function readEnvFile(path: string): Promise<NodeJS.Dict<string>> {
	let handle: FileHandle;
	try {
		handle = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return {};
		if (code === "ELOOP") return skip(path);
		throw err;
	}
	try {
		if (!(await handle.stat()).isFile()) return skip(path);
		return parseEnv(await handle.readFile("utf8"));
	} finally {
		await handle.close();
	}
}

function skip(path: string): NodeJS.Dict<string> {
	console.error(
		`warning: not reading ${path} for network.secrets: it is not a regular file`,
	);
	return {};
}

/**
 * A value from an env file the guest can read is no secret from it, and one
 * from `.env` is a value the guest can override by writing a `.env.local`, so
 * the file and every file that wins over it must be masked. `masked` as the
 * config writes it: both files sit at the project root.
 */
export function warnExposedSecrets(
	envFiles: EnvFiles,
	masked: readonly string[],
): void {
	envFiles.forEach((taken, name) => {
		const exposed = ENV_FILES.slice(ENV_FILES.indexOf(taken.file)).some(
			(file) => !masked.includes(file),
		);
		if (!exposed) return;
		console.error(
			`warning: ${name} is taken from ${taken.file}, which the sandbox can read or override; mask both .env and .env.local to prevent that`,
		);
	});
}

/**
 * What the guest's login shells source: each name set to its placeholder. With
 * no names it is empty, so a secret dropped from the config leaves the guest.
 */
export function placeholderProfile(grants: readonly SecretGrant[]): string {
	return secretNames(grants)
		.map((name) => `export ${name}=${placeholderFor(name)}\n`)
		.join("");
}

function assertFitsHeader(name: string, value: string): void {
	try {
		validateHeaderValue("authorization", value);
	} catch {
		throw new Error(
			`network.secrets: ${name} holds a character that cannot go in a request header`,
		);
	}
}
