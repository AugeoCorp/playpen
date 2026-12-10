# playpen

Per-project [Lima](https://lima-vm.io) VMs for running coding agents without
handing them your host filesystem. The project directory is mounted read-write
at the same path inside the guest, minus the paths the project config masks, and
the sandbox's own Claude history directory at `~/.claude/projects`. Nothing else
of yours is, unless the project config asks for a directory read-only and you
approve it.

```
cd ~/projects/api
playpen claude
```

## Requirements

- Linux host with Lima ≥ 2.0 and QEMU
- Node ≥ 23.6 with TypeScript support (runs `.ts` directly, no build);
  `mise install` gives you the pinned one from `mise.toml`
- [bubblewrap](https://github.com/containers/bubblewrap) and
  [socat](http://www.dest-unreach.org/socat/), for the network fence
  (`brew install socat` on a Homebrew host)
- For a project with `masked`: FUSE (`/dev/fuse`, and `fusermount3` from fuse3).
  On linux/amd64, playpen downloads the masking view CI built from `filter/` on
  `main`, and checks it against the release's `SHA256SUMS`. Elsewhere, or on a
  branch whose `FUSEVIEW_VERSION` is not released yet, it builds the view on
  first use with Go 1.21 or newer, which fetches the Go version `filter/go.mod`
  names

`playpen doctor` checks all of it.

## Install

```
git clone <repo> playpen && cd playpen
npm install
ln -s "$PWD/src/cli.ts" ~/.local/bin/playpen
```

## Commands

```
playpen start                    create or start the sandbox for this directory
playpen shell [--keep]           shell in the guest, then stop the VM
playpen run [--keep] -- <cmd>    run a command, then stop the VM
playpen claude [--keep] [args]   run Claude Code, then stop the VM
playpen setup                    re-run the project's setup steps
playpen list | stop [--force] | remove --yes [--force]
playpen image show | doctor
playpen completion bash|zsh      print a completion script for that shell
```

`up`, `ls` and `rm` still work, and tab-complete to the full name.

Tab completion, once per shell:

```
playpen completion bash > ~/.local/share/bash-completion/completions/playpen
playpen completion zsh  > "${fpath[1]}/_playpen"
```

Sessions in the same project share one VM. The last one to exit stops it, so
quitting one `playpen claude` no longer cuts off another. `stop --force` and
`remove --force` override that and cut every session off; they are only needed
while one is attached. `playpen list` shows the count under `ATT`, and the
sandbox's network fence under `NET`: `sealed` (fenced, gatekeeper answering, and
the guest proved it can reach it), `no egress` (fenced with a gatekeeper, but
the guest cannot reach it -- check
`playpen run -- systemctl status playpen-tun2proxy`), `no gate` (fenced, but no
gatekeeper is answering -- run `playpen start`), `OPEN` (running outside the
fence -- stop it and start it again), or `-` (stopped).

`playpen claude` copies an allowlist from `~/.claude` (instructions, settings,
skills, plugins, OAuth token). `--no-auth` withholds the token, API-key settings
and account identity. `--no-sync` skips the rest.

Claude's transcripts and memory are written straight to the host, to
`$XDG_DATA_HOME/playpen/history/<sandbox>/` (`~/.local/share` by default),
mounted at the guest's `~/.claude/projects`. A rebuild, `remove` or a crashed VM
leaves them there for the next `start`.

## Config

Optional `playpen.config.ts` in the project root:

```ts
export default { masked: ["node_modules"], setup: ["npm ci"] };
```

`examples/playpen.config.ts` shows every key, with a note on each.

| Key       | Type                                                                                                                                                   | Effect                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `memory`  | `number`                                                                                                                                               | The sandbox's memory in GiB. Default 8.                                                                                             |
| `masked`  | `string[]`                                                                                                                                             | Project-relative paths the guest never reads, guarded by path, not content; it gets its own writable copy at each                   |
| `mounts`  | `string[]`                                                                                                                                             | Host dirs mounted read-only at the same path in the guest, each approved separately                                                 |
| `setup`   | `string[]`                                                                                                                                             | Shell commands run in the guest, after masks, in order                                                                              |
| `network` | `{ allow?: string[]; mode?: "enforce" \| "log"; ports?: (number \| { host: number; guest: number })[]; secrets?: { env: string; hosts: string[] }[] }` | Hosts this project may reach, on top of the ones playpen ships, host ports it sees at its own `localhost`, and credentials it names |

- `memory` is a whole number of GiB, `16` for 16 GiB. An existing sandbox takes
  a new value the next time its VM boots, with nothing rebuilt; one that is
  running says so and waits for `playpen stop && playpen start`. Taking the key
  out leaves the memory where it was. A value that is not a whole number above
  zero stops the config loading rather than being skipped.
- `masked` paths are simply not in the mount. The rule: the guest can only read
  or write a file whose current path is inside the project and not masked. The
  project reaches the guest through a view, run on the host, in which each
  masked path is an empty, read-only placeholder: a file if the host has a file
  there when the VM starts, a directory otherwise. Create a masked file on the
  host before starting. What the rule means:
  - Hard links keep their names: after `ln .env x` on the host the guest reads
    and writes `x`.
  - Symlinked folders above an entry aren't followed, so list the real path.
  - Masking a symlink hides only the link: list the target too.
  - A deleted file follows its last name; if that was masked it stays
    unreadable.
  - A file the guest holds open can't be read or written where it now lives
    after the host moves it onto a masked path or out of the project. The
    guest's own kernel may still serve its cached copy of the old contents, and
    the guest's writes never reach the host.
  - The guest can never read a masked path. A guest write, truncate or attribute
    change that races the host renaming that same file onto a masked path can
    land; the guest still can't read it back.
- Over each placeholder the guest binds its own writable copy, a file or a
  directory to match. It starts empty, lives on the VM's disk rather than the
  slow 9p share, and survives stop and start. Host and guest keep separate
  contents there: a `node_modules` built for each platform, or the guest's own
  `.env`.
- A sandbox's project share moves onto the view when its project gains its first
  mask, and off it when it loses its last, at the VM's next boot and with no
  rebuild. A stopped sandbox whose share cannot be moved onto the view does not
  start, since the guest would read its masked paths; `start` says to rebuild
  it.
- Masks added or changed while the VM runs take effect at its next start,
  `playpen stop && playpen start`, and `start` warns until then.
- If the view exits or stops responding, playpen force-stops the VM, since the
  guest has no project without it, and says why when the session's shell returns
  and again at the next `start`.
- A `masked` entry that cannot be honoured, such as an absolute path, one that
  leaves the project, or a glob, stops `start` with the entry and the reason,
  rather than being skipped and shared.
- `mounts` entries are absolute, `~/`-relative, or relative to the project, so a
  sibling checkout is `../shared-lib`. The guest can write the config, so an
  entry is only a request: `start` asks before mounting each new path, and
  without a terminal it is left out. Home, every `~/.*` directory (where
  credentials live, package caches like `~/.m2` included), the system
  directories, playpen's and Lima's own state, and anything overlapping the
  project are refused, symlinks followed first. Changing the list takes a
  rebuild, which `start` offers. Read-only is enforced by QEMU on the host, not
  by the guest.
- `setup` runs on create and after a rebuild, never on start. Nothing is
  inferred from a lockfile. `playpen setup` re-runs it.
- `network.allow` is a list of names, not addresses: an entry is a hostname,
  optionally with a port, and covers that name and everything under it, so
  `*.example.com` is rejected — `example.com` already says it. Named with a
  port, it may resolve to a LAN address as well as a public one, on that port
  alone; named without one, it must resolve to a public address. Neither ever
  reaches this machine — only `localhost:PORT` does that. Link-local addresses
  and the 0.0.0.0 spelling of loopback are never reached either way. An IPv4
  literal is the other address you can name: it needs a port, and it may be on
  your LAN, but never an address of this machine.
- `localhost:PORT` means your machine, not the guest's: the computer running
  playpen, on that one port. Inside the guest, `localhost` still means the guest
  itself and never leaves the VM, so the guest reaches your machine by the name
  `host.playpen.internal` instead: `http://host.playpen.internal:11434/` gets to
  your Ollama if and only if `localhost:11434` is listed. The port is required;
  a bare `localhost` would mean every service on your machine and is rejected.
- `network.ports` puts a port on your machine at the guest's own `localhost`
  too, for a client in the guest you cannot point at `host.playpen.internal` —
  an MCP server configured as `http://localhost:4321/`, say. `1234` is the same
  port on both sides; `{ host: 1234, guest: 4321 }` moves it. An entry is a
  grant of that host port, so it implies `localhost:1234` and you do not list
  that as well; the gatekeeper logs each connection as
  `host.playpen.internal:1234`, like any other. The guest port must be free in
  the guest: `playpen start` warns and carries on if something there already
  holds it. A stdio MCP server is a process, not a port, and this does not cover
  it.
- `network.secrets` names credentials from your environment, or from the
  project's `.env.local` or `.env`, that the sandbox may use on given hosts:
  `{ env: "GH_TOKEN", hosts: ["github.com"] }`. Names only, never a value — the
  file sits in the project directory, which the sandbox mounts. `env` is an
  upper-case variable name, but not one playpen itself reads (`PATH`, `HOME`,
  `XDG_DATA_HOME` or `LIMA_HOME`); each host is a plain hostname, with no port
  and not an address. Injection matches the host exactly; the allow entry it
  implies covers subdomains, like any entry in `allow`. A mistake here stops the
  config loading rather than being skipped. Every command that brings the
  sandbox up (`start`, `run`, `shell`, `claude`, `setup`) needs each variable
  set, and says which are not. Your environment is read first; only when a
  variable is unset or empty there are the project's `.env.local`, then `.env`,
  read, and only the named variables are taken from them. A file that is not a
  regular file (a link, a directory) is skipped, with a line saying so. Both
  files sit in the project directory, which the sandbox can read and write, so
  when secrets live in them list both `.env` and `.env.local` in `masked`;
  otherwise the sandbox can read a value there or override one in `.env`, and
  `start` warns about each. Inside the sandbox each variable holds a
  placeholder, `playpen-secret-gh-token` for `GH_TOKEN`, never the value. On the
  way out, the placeholder is swapped for the value in the `Authorization`
  header of HTTPS requests to exactly those hosts on port 443, which is where
  `gh`, `git`, `curl -u` and npm put a token; no other header, body or URL gets
  it. A host that echoes `Authorization` back hands the value to the sandbox, so
  grant a secret only to hosts you would send it to anyway. A secret added or
  changed while the sandbox runs takes effect after
  `playpen stop && playpen start`; one removed still applies on a connection
  already open, until it closes. A host whose certificate comes from a private
  or corporate authority gets a 502 unless `NODE_EXTRA_CA_CERTS` names that
  authority when `playpen start` runs. Every sandbox trusts a certificate
  authority made for this install, whose key stays on the host
  (`docs/NETWORK.md`, "Secrets"); the first `start` after upgrading rebakes the
  base and offers each sandbox a rebuild.
- `mode: "log"` records what the sandbox reaches and blocks nothing on the
  internet side; your own machine's localhost stays closed in every mode. Use it
  to find the hosts a project needs, then list them; the default is `enforce`.
- The file is imported on the host and runs as you. `setup` commands do not —
  they run in the guest.
- playpen prints the file and asks before executing it, again whenever it or
  anything it imports changes. Approvals live outside the project, so a sandbox
  cannot approve its own edits.
- A file you approved before is shown whole, with the lines that changed marked
  `-` as you approved them and `+` as they are now. The approved copy is kept
  outside the project. Every line of a new file is marked `+`, and so is every
  line of a changed file whose approved copy is missing, does not match the
  approval, or is too long to compare. A change to only line endings is named.
- The prompt shows control characters, format characters such as bidi overrides,
  and characters that draw as nothing as escapes like `\u{1b}`, and says when it
  has. It starts a new line wherever JavaScript ends one. An emoji written with
  U+FE0F is escaped too, since U+FE0F draws as nothing. Look-alike letters from
  other scripts, such as a Cyrillic `а`, are not caught. Nor are right-to-left
  letters such as Hebrew or Arabic: a bidi-aware terminal can reorder text
  around them.
- A config that is not approved, or fails to load, refuses the start: no
  terminal to ask on, a "no" at the prompt and a broken file all stop it. An
  approved config that is deleted is asked about like any other change.

Reasoning in `docs/spec.md`.

## Scope

Threat model is the host filesystem. A sandbox VM also runs inside a network
namespace with no route out of it: every connection the guest opens arrives at a
gatekeeper on the host, which allows it by name or refuses it. Guest root cannot
reach around that, but an allowed destination is still a way out --
`docs/NETWORK.md` says what this does and does not contain. See `docs/PLAN.md`
for known rough edges and `docs/spec.md` for the design.
