import { basename, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { exists } from "../fs.ts";
import { describeIssue } from "../issue.ts";
import { isPort } from "../network/names.ts";
import {
	isEnvName,
	type PortForward,
	parseEntry,
	parseSecretHost,
	type SecretGrant,
} from "../network/policy.ts";

export const CONFIG_FILE = "playpen.config.ts";

/** `.js` is accepted so a project without a TypeScript toolchain can still name two directories. */
export const CONFIG_FILES = [CONFIG_FILE, "playpen.config.js"] as const;

/** The file this replaced. Detected only so we can say it is no longer read. */
export const LEGACY_IGNORE_FILE = ".playpenignore";

export const networkMode = z.enum(["enforce", "log"], {
	error: 'must be "enforce" or "log"',
});

export type NetworkMode = z.infer<typeof networkMode>;

/**
 * `allow` is matched by name: an entry is a hostname, optionally with a port,
 * and covers that name and everything under it — which is why `*.example.com`
 * is refused rather than read as a longer spelling of `example.com`. The name
 * is checked before it resolves. Named with a port, it may resolve to a LAN
 * address as well as a public one, on that port alone; named without one, it
 * must resolve to a public address, on any port. Neither ever reaches this
 * machine: `localhost:PORT` below is the one entry that does. An IPv4
 * literal is the other way to name a LAN address directly, and it too needs
 * a port, so that one entry cannot reach every service at an address.
 * Link-local addresses and the 0.0.0.0 spelling of loopback are never
 * reached, port or not.
 *
 * `localhost:PORT` means this machine, the one running playpen, not the
 * guest: the guest's own `localhost` never leaves the VM, and it reaches this
 * machine by the name `host.playpen.internal`, which maps to that port only
 * when the entry exists. The port is required.
 *
 * `ports` puts a port on this machine at the guest's own `localhost` too, for
 * a client in the guest that cannot be pointed at `host.playpen.internal`: a
 * number is the same port on both sides, `{ host, guest }` moves it. Each one
 * is a grant of that host port, so it brings its `localhost:<host>` entry
 * with it rather than needing one in `allow`. The guest port has to be free
 * in the guest.
 *
 * `secrets` names credentials from this machine's environment, or the
 * project's `.env.local` or `.env`, that the sandbox may use on given hosts: `{ env: "GH_TOKEN", hosts: ["github.com"] }`.
 * Names only, never a value: this file sits in the project directory, which
 * the sandbox mounts. The guest holds a placeholder, which the gatekeeper
 * replaces with the value in the `Authorization` header of HTTPS requests to
 * these hosts. Each host is a plain hostname, not an address and without a
 * port; injection matches it exactly, and it is allowed as if it were in
 * `allow`, which covers its subdomains. A mistake in `secrets` fails the load
 * rather than being dropped.
 *
 * `mode: "log"` records verdicts and refuses nothing, for finding out what a
 * project reaches. It is never the default.
 */
export interface NetworkConfig {
	allow?: string[];
	mode?: NetworkMode;
	ports?: Array<number | PortForward>;
	secrets?: Array<{ env: string; hosts: string[] }>;
}

export interface PlaypenConfig {
	/**
	 * The guest's memory in GiB, a whole number. A new sandbox without it gets
	 * playpen's default. On an existing sandbox it takes effect the next time
	 * the VM boots, with no rebuild; taking the key out leaves the memory where
	 * it was.
	 */
	memory?: number;

	/**
	 * Project-relative paths, directories or files, that are simply not in the
	 * mount: the guest can only read or write a file whose current path is
	 * inside the project and not masked. The project reaches the guest through
	 * a view in which each one is an empty, read-only placeholder. Over the
	 * placeholder the guest binds its own writable copy on the VM disk, so host
	 * and guest keep separate contents there, as they must for native modules
	 * and toolchain builds.
	 *
	 * Hard links keep their names. Symlinked folders above an entry aren't
	 * followed, so list the real path. Masking a symlink hides only the link.
	 * A deleted file follows its last name, as /proc reports it, with
	 * " (deleted)" on the end. A file the guest holds open can't be read or
	 * written where it now lives after the host moves it onto a masked path or
	 * out of the project; the guest's kernel may still serve its cached copy.
	 *
	 * Each placeholder, and the guest's copy over it, is a file if the host has
	 * a file there when the VM starts and a directory otherwise, so create a
	 * masked file on the host first. Masks added while the VM runs take effect
	 * at its next start.
	 *
	 * One concrete relative path per entry; a bind mount needs a single target,
	 * so globs are unsupported. An entry that is absolute, not in normal form,
	 * leaves the project or is a glob stops `start` rather than being skipped.
	 */
	masked?: string[];

	/**
	 * Host directories mounted read-only into the guest, each at its own path.
	 * An entry is absolute, `~/`-relative, or relative to the project, so a
	 * sibling checkout is `../shared-lib`.
	 *
	 * The guest can write this file, so naming a path here is a request, not a
	 * grant: `start` asks for each new one before mounting it, and a path that
	 * is refused or not yet approved is left out. Home, every `~/.*`
	 * directory, the system directories and playpen's own state are refused
	 * outright, as is anything overlapping the project. Changing the list needs a rebuild, which `start` offers.
	 */
	mounts?: string[];

	/**
	 * Shell commands run in the guest, in order, on create and after a rebuild.
	 * `playpen setup` re-runs them.
	 *
	 * Declared rather than inferred: a masked `node_modules` is empty in a new
	 * sandbox, but `npm ci`, `pnpm i` and `uv sync` are not interchangeable, so
	 * guessing from a lockfile would be wrong often enough to be worse than
	 * saying nothing.
	 */
	setup?: string[];

	/**
	 * Hosts this project may reach, on top of the list playpen ships. Every
	 * outbound connection from the sandbox is checked against the two together.
	 */
	network?: NetworkConfig;
}

/**
 * Optional: a plain `export default { masked: [...] }` works identically, which
 * matters because a project you sandbox will rarely have playpen installed.
 */
export function defineConfig(config: PlaypenConfig): PlaypenConfig {
	return config;
}

export interface LoadedNetwork {
	allow: string[];
	mode: NetworkMode;
	ports: PortForward[];
	secrets: SecretGrant[];
}

export interface LoadedConfig {
	/** In GiB. Undefined when the project names none. */
	memory?: number | undefined;
	masked: string[];
	/** As written: resolving and approving a path needs the host, not the schema. */
	mounts: string[];
	setup: string[];
	network: LoadedNetwork;
	/** `masked` entries dropped by validation, verbatim; any one stops `start`. */
	rejected: string[];
	/** `mounts` entries dropped by validation, verbatim. */
	rejectedMounts: string[];
	/** `setup` entries dropped by validation, verbatim. */
	rejectedSetup: string[];
	/** `network.allow` entries dropped by validation, verbatim. */
	rejectedNetwork: string[];
	/** Why the config was not loaded, when it was not. */
	error?: string;
}

export interface ConfigResult extends LoadedConfig {
	legacyIgnore: boolean;
}

/**
 * A list whose bad entries are dropped and kept verbatim for a warning; only a
 * value that is not a list at all fails the load.
 */
function lenientList<T>(entry: z.ZodType<T>) {
	return z
		.array(z.unknown(), { error: "must be an array of strings" })
		.default([])
		.transform((entries) => {
			const kept: T[] = [];
			const dropped: string[] = [];
			for (const raw of entries) {
				const result = entry.safeParse(raw);
				if (result.success) kept.push(result.data);
				else dropped.push(String(raw));
			}
			return { kept, dropped };
		});
}

/**
 * A mask becomes a mount target inside the project, so anything that escapes
 * the project directory would let the config bind-mount over arbitrary guest
 * paths. Surrounding whitespace is refused, not trimmed: it is part of a file
 * name, so `"secret "` trimmed would mask `secret` and leave `secret ` readable.
 * An entry not in normal form, such as `./.env` or `config/../.env`, is
 * refused rather than cleaned, so each entry is the path it masks. One
 * trailing `/` marks a directory, as in `.gitignore`, and is dropped: it names
 * the same path.
 */
const maskEntry = z
	.string()
	.refine((entry) => entry === entry.trim())
	.refine((entry) => !entry.startsWith("/"))
	.transform((entry) => entry.replace(/\/$/, ""))
	.refine((path) => path === normalize(path) && !path.endsWith("/"))
	.refine(
		(path) => path !== "." && !path.startsWith("..") && !path.includes("*"),
	);

/**
 * Only shape here. Where a path points is decided on the host when the sandbox
 * starts, because it depends on the project directory and the filesystem.
 */
const mountEntry = z
	.string()
	.trim()
	.refine((entry) => entry !== "" && !entry.includes("*"));

/**
 * Only shape is checked. The command itself is not parsed or restricted: it
 * runs in the guest, which already executes the project's code by design, and
 * a project that wanted to run something could put it in a package script
 * anyway. What matters is that nothing here reaches the host.
 */
const setupEntry = z.string().trim().min(1);

/**
 * An entry names what the guest asks for, not what it ends up connecting to,
 * so anything that is not a name to compare against — a scheme, a path, a
 * wildcard — is dropped rather than guessed at. IPv6 literals are dropped for
 * the same reason and are simply not supported yet. `parseEntry` in
 * network/policy.ts decides all of that, because it is also what matches a
 * request: an entry that passes here cannot mean something else there.
 */
const allowEntry = z
	.string()
	.transform((raw) => parseEntry(raw)?.text)
	.pipe(z.string());

const PORT_ENTRY =
	"must be a port number or { host, guest }, each from 1 to 65535";

/** A number is the same port on both sides; `{ host, guest }` moves it. */
const portEntry = z.union(
	[
		z
			.number()
			.refine(isPort, { error: PORT_ENTRY })
			.transform((port) => ({ host: port, guest: port })),
		z
			.object({ host: z.number(), guest: z.number() })
			.refine(({ host, guest }) => isPort(host) && isPort(guest), {
				error: PORT_ENTRY,
			}),
	],
	{ error: PORT_ENTRY },
);

/**
 * The guest port is what a listener binds, so two entries on one guest port
 * cannot both be honoured; the host port may repeat.
 */
const portForwards = z
	.array(portEntry, {
		error: "must be an array of a port number or { host, guest }",
	})
	.superRefine((forwards, ctx) => {
		const guests = forwards.map((f) => f.guest);
		const twice = guests.find((guest, i) => guests.indexOf(guest) !== i);
		if (twice !== undefined)
			ctx.addIssue({
				code: "custom",
				message: `names guest port ${twice} twice`,
			});
	});

const SECRET_ENV = "must be an environment variable name like GH_TOKEN";

/**
 * Read by playpen itself, which deletes each secret's variable from its own
 * environment at `start`.
 */
const OWN_VARIABLES = ["PATH", "HOME", "XDG_DATA_HOME", "LIMA_HOME"];

function isOwnVariable(name: string): boolean {
	return OWN_VARIABLES.includes(name) || name.startsWith("PLAYPEN_");
}

/**
 * A secret is injected into an HTTP header for a named host, so an address or a
 * port has nothing to match. `parseSecretHost` in network/policy.ts decides,
 * because policy.json is read back through it.
 */
const SECRET_HOST = "must be a hostname, without a port and not an address";

const secretHost = z
	.string({ error: SECRET_HOST })
	.transform((raw) => parseSecretHost(raw))
	.pipe(z.string({ error: SECRET_HOST }));

/**
 * Strict: a `value` written here would be a secret in a file the guest can
 * read, and an object schema would otherwise strip it silently.
 */
const secretEntry = z.strictObject(
	{
		env: z
			.string({ error: SECRET_ENV })
			.refine(isEnvName, { error: SECRET_ENV })
			.refine((name) => !isOwnVariable(name), {
				error: (issue) =>
					`is ${String(issue.input)}, which playpen itself uses, so it cannot be a secret`,
			}),
		hosts: z
			.array(secretHost, { error: "must be an array of hostnames" })
			.min(1, { error: "must name at least one host" }),
	},
	{
		error: (issue) =>
			issue.code === "unrecognized_keys"
				? "must be { env, hosts } and nothing else; a value never goes in this file"
				: "must be { env, hosts }",
	},
);

const MEMORY = "must be a whole number of GiB, like 16";

const secrets = z.array(secretEntry, {
	error: "must be an array of { env, hosts }",
});

/**
 * Shape problems — `allow` that is not an array, a `mode` that is neither
 * spelling, any `ports` or `secrets` entry at all that is wrong — fail the load
 * rather than being dropped: a `mode` meant to say "log" that was quietly
 * dropped would enforce instead, a dropped port would leave a client in the
 * guest talking to whatever else holds that port, a dropped secret host would
 * let the guest's placeholder reach that host unswapped, and a dropped entry
 * or a stray `value` key would hide behind a warning.
 */
const networkSchema = z
	.object(
		{
			allow: lenientList(allowEntry),
			mode: networkMode.default("enforce"),
			ports: portForwards.default([]),
			secrets: secrets.default([]),
		},
		{ error: "must be an object" },
	)
	.prefault({});

/**
 * Fails the load rather than being dropped: a sandbox quietly started with the
 * default would look like the setting had taken effect.
 */
const memory = z
	.number({ error: MEMORY })
	.int({ error: MEMORY })
	.positive({ error: MEMORY })
	.optional();

const configSchema = z
	.object(
		{
			memory,
			masked: lenientList(maskEntry),
			mounts: lenientList(mountEntry),
			setup: lenientList(setupEntry),
			network: networkSchema,
		},
		{
			error: (issue) =>
				issue.input === undefined
					? "has no default export"
					: "must default-export an object",
		},
	)
	.transform(
		({
			memory,
			masked,
			mounts,
			setup,
			network: { allow, mode, ports, secrets },
		}): LoadedConfig => ({
			memory,
			masked: masked.kept,
			mounts: [...new Set(mounts.kept)],
			setup: setup.kept,
			network: { allow: [...new Set(allow.kept)], mode, ports, secrets },
			rejected: masked.dropped,
			rejectedMounts: mounts.dropped,
			rejectedSetup: setup.dropped,
			rejectedNetwork: allow.dropped,
		}),
	);

export function validateMasks(entries: readonly unknown[]) {
	const { masked, rejected } = configSchema.parse({ masked: entries });
	return { masked, rejected };
}

export function validateMounts(entries: readonly unknown[]) {
	const { mounts, rejectedMounts } = configSchema.parse({ mounts: entries });
	return { mounts, rejected: rejectedMounts };
}

export function validateSetup(entries: readonly unknown[]) {
	const { setup, rejectedSetup } = configSchema.parse({ setup: entries });
	return { setup, rejected: rejectedSetup };
}

export function validateNetwork(
	raw: unknown,
): LoadedNetwork & { rejected: string[]; error?: string } {
	const result = configSchema.safeParse({ network: raw });
	if (!result.success) {
		return {
			allow: [],
			mode: "enforce",
			ports: [],
			secrets: [],
			rejected: [],
			error: describeIssue(result.error),
		};
	}
	return { ...result.data.network, rejected: result.data.rejectedNetwork };
}

export async function hasLegacyIgnore(projectDir: string): Promise<boolean> {
	return exists(join(projectDir, LEGACY_IGNORE_FILE));
}

/** The config filename present in the project, or null. */
export async function findConfigFile(
	projectDir: string,
): Promise<string | null> {
	for (const name of CONFIG_FILES) {
		if (await exists(join(projectDir, name))) return name;
	}
	return null;
}

function explain(err: unknown): string {
	const code = (err as { code?: string } | null)?.code;
	if (code === "ERR_UNKNOWN_FILE_EXTENSION" || code === "ERR_NO_TYPESCRIPT") {
		return `this Node (${process.version}) cannot import TypeScript; playpen needs Node >=23.6 on the host`;
	}
	return err instanceof Error ? err.message : String(err);
}

/**
 * Execute a config file and validate its default export.
 *
 * This runs the file's code in the host process. Nothing here checks whether
 * that code was approved; callers loading a project's own config must go
 * through `loadTrustedConfig` in trust.ts, which hands this a snapshot of an
 * approved graph.
 */
export async function importConfig(file: string): Promise<LoadedConfig> {
	const name = basename(file);
	const empty: LoadedConfig = {
		masked: [],
		mounts: [],
		setup: [],
		network: { allow: [], mode: "enforce", ports: [], secrets: [] },
		rejected: [],
		rejectedMounts: [],
		rejectedSetup: [],
		rejectedNetwork: [],
	};

	let loaded: unknown;
	try {
		loaded = await import(pathToFileURL(file).href);
	} catch (err) {
		return { ...empty, error: explain(err) };
	}

	const result = configSchema.safeParse(
		(loaded as { default?: unknown }).default,
	);
	if (result.success) return result.data;
	return { ...empty, error: describeIssue(result.error, name) };
}

/** Ungated: executes the project's config in place. See `importConfig`. */
export async function loadProjectConfig(
	projectDir: string,
): Promise<ConfigResult> {
	const legacyIgnore = await hasLegacyIgnore(projectDir);
	const name = await findConfigFile(projectDir);
	if (name === null)
		return {
			masked: [],
			mounts: [],
			setup: [],
			network: { allow: [], mode: "enforce", ports: [], secrets: [] },
			rejected: [],
			rejectedMounts: [],
			rejectedSetup: [],
			rejectedNetwork: [],
			legacyIgnore,
		};
	return { ...(await importConfig(join(projectDir, name))), legacyIgnore };
}
