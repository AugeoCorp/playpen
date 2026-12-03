# Plan

Updated 2026-12-03. Design and reasoning are in `spec.md`; constraints that must
not be inverted are in `AGENTS.md`. The network fence's mechanism is in
`docs/NETWORK.md`. Update this when status changes.

## Status

Works end to end on Bazzite, Lima 2.2.0, Node 24. Baking the base takes ~75s
once; a sandbox then clones from it and boots in 10s. Restart ~20s.

| Area                                                               | State                  |
| ------------------------------------------------------------------ | ---------------------- |
| `start` `shell` `run` `list` `stop` `remove` `doctor` `image show` | done                   |
| `playpen claude` with `~/.claude` allowlist sync and `--no-auth`   | done                   |
| `playpen.config.ts` masks, trust gate on config execution          | done, verified on host |
| `image build`, base image + clone                                  | done, verified on host |
| `completion bash\|zsh`, generated from the citty command tree      | done; zsh unverified   |
| network fence (mechanism in `docs/NETWORK.md`)                     | done, see below        |
| masks the guest cannot read: FUSE view in `filter/`                | wired and supervised   |

## Known problems

- An existing sandbox does not pick up image or config changes, or a rebaked
  base, on its own. `start` notices both and offers a ~10s rebuild; declining
  keeps the old one running.
- `start` leaves 8GiB running until `stop`. Idle auto-stop deferred to v1; a
  forgotten VM happened twice in the first half hour, so revisit.
- Nothing collects old sandboxes or old bases, or the Claude history directories
  `remove` keeps on purpose. A clone costs almost nothing, but every
  `image build --force` and every image change leaves a ~2GB base behind.
  Unscheduled. `remove` boots nothing, so collecting sandboxes costs no boots.
- The history directory is named after the sandbox, not the VM, so two
  `$LIMA_HOME`s holding a sandbox for the same project mount one history
  directory into two VMs, which both write it.
- A sandbox made before the history mount has none, and its history is on its
  own disk, so recreating it to get the mount deletes that history. `remove` and
  the rebuild offer say so, and how to copy it into the project first.
- Leftovers from the one-time move to the history mount are no longer read: a
  history directory may hold `.playpen-kept/` and `.playpen-staging-*/`, and a
  `<sandbox>.tar` from before the mount is never imported. Delete them, or
  extract what you want, by hand.
- The history mount needs user xattrs on the data directory's filesystem (ext4
  and btrfs have them). Without them, creating anything in the mount fails, and
  nothing on the host checks for them yet.
- A sandbox made with the history mount before it became `mapped-xattr` keeps
  Lima's default model, under which the guest's modes and symlinks are real on
  the host. `playpen remove --yes && playpen start` gives it the new one and
  loses no history.
- Node 26 from nodejs.org and mise are both in the base, verified in a booted
  guest from wiped mise state: `npm test` runs natively (80 pass, nothing
  skipped, no compile-out); a project pinning `.node-version` installs and
  resolves it on the first login shell (~7s cold, ~30ms after); one pinning
  nothing falls through to the floor with no output.
- `mounts` in `playpen.config.ts` mounts host directories read-only, each
  approved on its own and recorded in `<trust>/<sandbox>.mounts.json`, since the
  paths are only known once the approved config has run. Lima's QEMU driver adds
  `readonly=on` to the 9p share for `writable: false`
  (`pkg/driver/qemu/qemu.go`, unchanged in Lima 2.2.0), so guest root cannot
  write it; virtiofs has no such option, and switching `mountType` would make
  the flag the guest's to lift. Mounts are written into a clone once, so a
  changed list is compared against the session record and offered as a rebuild.
  Verified 2026-10-21 with `playpen start` on Lima 2.2.0, in a container without
  KVM: the approval prompts, a `~/.ssh` symlink refused, the clone's `lima.yaml`
  and QEMU's `readonly=on`, the session record, and the rebuild offer when the
  list changed. In the guest, root could neither write, delete, rename, link,
  `chmod`, `chown` nor set times in the share, even after `mount -o remount,rw`,
  and the host copy was unchanged.
- `setup` in `playpen.config.ts` runs project-declared commands in the guest on
  create and rebuild, with `playpen setup` to re-run. Config parsing and the
  guest ordering are unit-tested; the actual run needs a host with `limactl`.
- Sessions in a project share a VM and hold leases, so the last one out stops
  it. Unit-tested with a fake Lima client; confirmed by hand with two
  `playpen claude`. A session killed before its cleanup leaves a lease behind;
  it is dead, so the next read reaps it.
- The completion scripts hold no command names: they ask `playpen __complete` on
  each keypress, which reads citty's own tree, so a new command completes
  without reinstalling anything. ~60ms per press; ~130ms for zsh, whose menu
  descriptions force every command module to load. The bash script was driven
  headlessly against real `COMP_WORDS`; nothing on this host has zsh, so the zsh
  script is syntax-unchecked and untried.
- No git identity or credentials in the guest; agents can commit, not push. Step
  2, and the only thing that blocks the core workflow.
- The network fence's mechanism -- the namespace, the gatekeeper, the two socket
  relays, the policy rules -- is described in `docs/NETWORK.md`, not here.
  Proved end to end against a real Lima VM by `src/network/e2e.ts`, in a
  container, on the probe template: boot behind the gatekeeper, `limactl shell`
  over the control socket once Lima's own ssh master is killed, an allowed host
  through tun2proxy and a denied one refused, the VM surviving a SIGKILLed
  helper, a reattach restoring egress, and teardown on `limactl stop`. What that
  run did not cover: `playpen start` itself, which reaches the fence through
  `ensureRunning` and is only unit-tested with the fence module faked, and the
  base image's tun2proxy unit, which the probe VM does not have (the e2e copies
  the binary in and starts it by hand).
- `playpen stop` followed at once by `playpen start` can report "running" while
  the VM is still shutting down: Lima's status and `qemu.pid` lag the stop for a
  few seconds. Seen once in the container; the helper's record disappearing is
  the reliable signal that the stop has finished. Once `qemu.pid` is gone,
  `bringUp` waits for that record before spawning a helper, so a VM started
  again inside the gap is not taken as up on the last run's record.
- The base's `claude code to be installed` readiness probe waits up to 600s for
  `claude` even when a provision layer already failed loudly in
  `cloud-init-output.log`, so a broken bake reports a timeout rather than its
  cause. A probe that also fails when a provisioning marker is missing would fix
  that.

## Next

### 1. Base image and clone — **done**

Bake `playpen-base-<hash>-<date>` once, `limactl clone` it per sandbox.

Spiked 2026-09-15 on Lima 2.2.0 + btrfs, plain Ubuntu base: clone reflinks and
is free -- 0.07s, 0.00B exclusive against 2.03GiB shared. Cold boot of a clone
is 10s, against ~90s to reprovision. The unlayered base provisioned in 38s; the
real layered one takes ~75s, most of it installing Claude Code. Two constraints
it turned up: `clone` refuses a running source, so a baked base is stopped and
never started again; and it prompts to start the new instance, so `start` must
pass `--tty=false`.

Base names carry the build date so you can see how old one is:
`playpen-base-<hash>-2026-09-15`. It is a label, not an expiry. Since the date
is outside the hash, lookup matches `playpen-base-<hash>-*` and takes the
newest; `image build --force` bakes a new dated base from the same definition,
which is how you pick up current packages.

Two things make a sandbox stale: its rendered template no longer matches the one
written at creation, or a newer base exists than the one it was cloned from.
`start` offers a rebuild rather than doing it -- a reclone is ~10s but discards
installed packages and masked directories, and `start` is routine. Claude
transcripts and memory are on the host and survive it. Without a TTY it
declines.

One base for now. `playpen.config.ts` does not choose an image.

A clone inherits the base's instance config, which is Lima's _resolved_ yaml:
`base:` consumed, `images:` filled in. Lima rejects a config that still has
`base:`, so playpen's rendered template cannot replace it -- `start` rewrites
only the empty `mounts` key the base leaves behind, and later, on a stopped
sandbox, the project's entry in it (section 7). Not `limactl edit --set` either:
lima builds yq with env operations disabled, so the cwd cannot be passed as
`strenv()`, and interpolating it is injectable. Nor its `--mount` flags, which
put every directory at its own path in the guest. `guard()` markers are baked
in, so provisioning stays skipped.

Masks therefore cannot be a provision entry -- nothing can add one to a clone.
They run from the host over `limactl shell` after every start, which they had to
do anyway since a bind does not survive a reboot. Changing `masked` now takes
effect on the next `start` without a rebuild.

Consequence: cpus, disk and mountType come from the base, so they cannot yet
vary per sandbox. They are global defaults today. Memory is the exception:
`limactl edit --memory` sets it on a stopped sandbox, new or existing, from
`memory` in `playpen.config.ts`, with no rebuild.

- [x] `image build`, with `--force` for a fresh dated bake
- [x] base naming, lookup by hash, newest wins
- [x] `start` clones and fills in the clone's empty `mounts`
- [x] `list` hides bases
- [x] a stale sandbox offers a rebuild instead of only warning
- [x] a sandbox on an older base than the newest is offered one too
- [x] `~/.claude/projects` is a host directory, `<data>/history/<sandbox>/`,
      created `0700` and mounted writable with the `mapped-xattr` 9p security
      model, so transcripts and memory are on the host as they are written and
      survive a rebuild, `remove`, and a VM that dies. It replaced an archive
      taken on destroy, which lost history to interrupted unpacks and to VMs
      stopped outside playpen. Nothing on the host reads inside it: the guest
      writes it. The guest shows it with the host user's gid, since 9p passes
      host ids through; Lima gives the guest user the host's uid, so it owns it
      and can write it.
- [x] verified on the host: a fresh sandbox clones and boots in 10s, with no
      package installs and no image download

### 2. Guest toolchain

Pin the `node()` layer to a Node that runs `.ts`: apt's `nodejs` on Ubuntu 26.04
is v22.22.1, which cannot. Add git identity and a push credential path. Both
change the image hash, so every existing sandbox will be offered a rebuild the
next time it is used.

### 3. Run playpen inside playpen

Nested virtualisation works in a sandbox today -- `/dev/kvm` is present and
`vmx` is exposed -- so the E2E checks could run there instead of on the host.
That removes the operator from the loop for every VM-touching change, and is
safer than host E2E: nested instances live in the guest's own `~/.lima` and
cannot reach real sandboxes, which host-side tests avoid only by naming.

Two things it cannot cover, which stay manual on the host: the guest disk is
ext4, so `clone` copies instead of reflinking, and KVM-in-KVM boots in tens of
seconds. Reflink and timing claims are only measurable on btrfs.

The open cost is where qemu and limactl live. In the base image they are ~100MB
every sandbox carries; installed on demand they are ~700MB re-downloaded after
every reclone. Decide alongside preset bases.

First test to write once this works: `start`, write a file under
`~/.claude/projects`, `remove --yes`, `start` again, assert it came back.
Verified by hand with the history mount on 2026-09-29, after an unclean
`limactl stop -f`, so this is about keeping it true. Automated checks otherwise
stay out of the way -- manual testing has been finding the real bugs.

### 4. Later, each small

- Run the config snapshot under `node --permission --allow-fs-read=<snapshot>`
  so approved code cannot write, spawn, or reach the network.
- macOS: `doctor` crashes on missing `findmnt`/`lsattr`; `vmType` is hardcoded
  to `qemu` where `vz` + `virtiofs` is native; the bash completion script uses
  `mapfile`, which the bash 3.2 Apple ships does not have.
- Idle auto-stop.
- Preset bases, selected from `playpen.config.ts`; later, defined there. Needs a
  cap or a GC story first: bases share no extents with each other, so one image
  per project is one full copy per project.

### 5. A measured built-in host list

`BUILTIN_ALLOW` in `src/network/policy.ts` is a guess, and says so in its own
comment. Replace it: run Claude Code against real projects on the maintainer's
machine with `network.mode: "log"`, read the hosts it actually reached out of
`gatekeeper.log`, then swap that list in for `BUILTIN_ALLOW` and drop the
"guess" wording from its comment and from `docs/NETWORK.md`.

### 6. `list` and `doctor` show fence state

In progress on this branch, by another agent: `playpen list` gains a `NET`
column and `playpen doctor` checks for `bwrap` and `socat`. Lands with this
branch.

### 7. Masks the guest cannot read

The contract: the guest never reads a masked path, whatever the host does at it.
Content the host puts under an unmasked name, a secret moved out of a masked
path included, is outside it. So is a VM that is already running when masks are
added: they take effect at its next start, and `start` warns until then. A
stopped sandbox whose clone still shares the project directly has its share
moved onto the view first; one whose share was not moved is never booted with
masks, and `start` refuses and says to rebuild it. The network helper refuses
again from the lima.yaml Lima boots, so a VM that stops after `start` looked is
not booted that way either. A `masked` entry that cannot be honoured, one with
leading or trailing whitespace included, stops `start` too, rather than being
skipped or trimmed.

Lima's 9p share is served from a FUSE view of the project, mounted on the host
as the user, in which every masked path is an empty, read-only placeholder
whatever the host does to the file behind it. The view stays live and
read-write, and `.env` stays a normal file on the host. The guest-side bind
still goes over each placeholder, so the guest has a writable copy of its own.

- [x] `filter/`, its own Go module: `mask/` holds the rules and no OS code, so a
      macOS backend can reuse it; `cmd/fuseview` is the Linux view. It guards
      exactly the paths listed in `masked`, by their current path. It resolves
      every host path with `openat2` beneath the project and through no symlink,
      and keys nodes by the path the guest walked. On every lookup, listing,
      link read, attribute read or change, read and write it refuses a file that
      now stands at or under a masked path, has left the project, or is no
      longer at the name the guest reached it by, so the guest loses a file the
      host moves or links into a masked path at once, even through a handle it
      already holds. Reads, writes and attribute changes check before and after.
      It answers statfs for placeholders (zeros crash qemu's 9p server).
      Host-side `go test` mounts it; nothing VM-side yet.
- [x] `start` shares the view instead of the project, at the project's path in
      the guest. `src/share/` is the seam: `platform.ts` picks the Linux view
      (`fuseview.ts`) or a macOS stub that refuses to start with masks. The
      network helper mounts the view before the VM boots, adopts it on a
      reattach, and stops it once the VM is gone; `start` names the masks in
      `share.json` whenever the project has any, as it asks for a policy in
      `policy.json`. `start` fetches or builds `fuseview` on first use, before
      it spawns the helper, into `<data>/share/bin/fuseview-v<N>`; only a start
      that boots the VM gets it, before it stops or edits anything, and one that
      attaches to a VM running on its view gets nothing. The view's record holds
      the `FUSEVIEW_VERSION` it runs; a start that attaches to a VM whose view
      is another version warns and attaches, and says nothing for a record from
      before versions were kept. A project with no masks shares the project
      directly, as before.
- [x] Gaining the first mask or losing the last moves the project share in a
      stopped sandbox's `lima.yaml`, with no rebuild: the share is the only part
      of the template a mask changes. It is the same edit that fills in a
      clone's `mounts`, `lima.rewriteConfig`: the one entry playpen wrote,
      matched exactly and replaced atomically, on playpen's own instances only.
      Only a sandbox Lima reports as `Stopped` is edited; in any other state,
      Broken included, a guest may still be up on the old share, so it is not
      edited: a running one whose guest can read its masked paths is warned and
      told to restart, and any other is refused. A failed move onto the view
      refuses the start, so a masked sandbox never boots sharing the project
      directly; a failed move off it warns and starts, still on the view, which
      then masks nothing. Whether the view runs is read from `lima.yaml` after
      the move. Nor is it edited while an earlier helper for the sandbox runs: a
      VM an interrupted `start` left booting reads `Stopped` though Lima may
      already have read `lima.yaml`, so `start` first waits for that helper as
      `bringUp` does (`settledFenceStatus`), then reads the VM again.
- [x] README: Requirements gains fuse3 and Go, and `masked` states the contract.
- [x] The helper and the inside half tell whether the VM runs from `qemu.pid`
      and /proc, matching qemu's `-pidfile` to the instance, never from
      `limactl list`, which stats every mount's location, so a dead view reads
      there as stopped and a hung one blocks; the inside half reads the ssh port
      from Lima's `ssh.config`. `fenceStatus` matches qemu the same way, so a
      pid recycled to another instance's qemu is not taken for this one. A force
      stop through `lima.stop` SIGKILLs a qemu still running after it.
- [x] Supervision: every few seconds while the VM is up, on its own timer from
      the moment the view is mounted or adopted, the helper checks that
      `fuseview` still runs and probes the mount with `stat --file-system` in a
      child process, one at a time. A view that exited, whose probe has run 15
      s, or whose probe found its connection gone (ENOTCONN or ECONNABORTED),
      stops the VM: one still running has its FUSE connection aborted through
      fusectl (the minor recorded from mountinfo when it mounted, and only while
      its mount still holds it) and is killed first, since what blocks on it
      cannot die until it goes. Its dead mount is then unmounted, since
      `limactl stop -f` stats every mount's location and kills nothing when one
      fails. The stop is a force stop through `lima.stop`, which SIGKILLs a qemu
      still running after it. What throws is tried again on the next pass. The
      reason goes in `<data>/share/<sandbox>/stopped` before any of that, said
      when the session's shell returns (which then leaves the stop to the
      helper) and by the next `start`, which clears it. The helper writes its
      record, not ready, before it mounts the view, so a second `start` waits
      for it rather than starting a second helper. A view that exits or hangs
      while no helper runs is caught by the next `start`, `stop` or `remove`,
      before it asks Lima anything: it is abandoned as the helper would, and the
      VM force stopped, with its reason, if its qemu still runs. Until then the
      guest waits on it, and nothing leaks. A `start` that finds a running VM
      whose view is gone stops it and boots it fresh. `doctor` warns when
      fusectl is not mounted. The helper's guest commands run from `/`, so
      Lima's workdir lookup does not go through the view.
- [x] One sandbox's failed view does not stall another's: Lima is asked about
      one instance at a time, by name, and lists names without inspecting any,
      and `list` names a failed unwatched view without asking it. Lima's network
      reconcile still inspects every instance, so `start`, `stop` and `remove`
      refuse, naming the sandbox, while another's view hangs with no helper.
- [x] A sandbox record that is there but will not parse is never read as absent:
      `readRecord` (`src/record.ts`) reads every JSON record under the data
      directory's `net/` and `share/`, a missing file as none and an unparseable
      one as an `UnreadableRecord` naming it. `start` refuses a sandbox whose
      `helper.json` or `view.json` it cannot read, since read as absent either
      would have it start a second helper or force stop a healthy VM: another
      playpen started it, and `playpen stop && playpen start` is the fix. `stop`
      and `remove` go without them: the view is found from mountinfo and the
      `fuseview` whose argv names the mountpoint, and checked as one no helper
      watches, before Lima is asked; once qemu is gone, any `__net-helper` for
      the sandbox, found by argv, gets 30 s to exit (`stop` refuses, naming it,
      if it does not), then the fence's leftovers, the view and both records go.
      Another sandbox's view, checked before Lima is asked, is found the same
      way when its records cannot be read.
- [x] A release of `fuseview` built in CI that playpen fetches, so a linux/amd64
      host needs no Go. Playpen expects one version, `FUSEVIEW_VERSION` in
      `src/share/build.ts`, and names the binary and its release `fuseview-v<N>`
      with `fuseviewName()`. A host that has that binary in `<data>/share/bin/`
      uses it, with no hashing and no network; a host that lacks it fetches the
      release, else builds `filter/`. A change to `filter/` or to
      `FUSEVIEW_RECIPE` bumps the version, or no host picks it up: Verify fails
      a change under `filter/`, against the pull request's base or the previous
      commit on `main`, that leaves the `FUSEVIEW_VERSION` line as it was.
      `.github/workflows/fuseview.yml` runs on a push to `main` that touches
      `filter/` or `src/share/build.ts` and publishes the version once: when its
      release exists, it builds anyway and fails unless the bytes match the
      release's `SHA256SUMS`, which also catches a recipe change without a bump.
      It publishes `fuseview-linux-amd64`, built by the same `compileFuseview()`
      as a local build (static, `-trimpath -buildvcs=false -ldflags=-s -w`, with
      `GOWORK=off GOFLAGS=-mod=readonly`), so both give the same bytes from the
      same source and Go, and its `SHA256SUMS`. Integrity failures stop the
      start: a checksum mismatch, or a `SHA256SUMS` that lacks the binary or
      lists one that is missing. Availability failures, no release for this host
      or version, GitHub unreachable, answering an error, silent for 30 s or
      dropping mid-body, say why on stderr and build with the `go` on PATH. A
      branch that bumps the version builds it locally until `main` releases it;
      after editing `filter/` again on that branch, delete the local build to
      rebuild it. Binaries of other versions go once unused for 30 days.
      `doctor` says which of the three a masked start will use. We trust this
      repo's releases, which means Actions and anyone with write access: the
      checksum catches a corrupted download, not a compromised repo.
- [ ] A linux/arm64 release.

Outside the contract, known limits:

- Anything the host copies, renames, moves or hard-links out of a masked path is
  an ordinary file at its new name, files under a masked directory the host
  moves away included. After `ln .env x` on the host the guest reads `x`, and
  writing `x` writes the host's `.env`.
- Masking a symlink hides the link only, not its target: list the target too.
- Temporary files the host writes under other names, such as `sed -i`'s, are
  readable while they exist.
- A placeholder's type is the host entry's when the view mounts.

## Tests

```
npm run typecheck
npm test
```

Inside a sandbox, compile out first:
`npx tsc --noEmit false --rewriteRelativeImportExtensions --outDir <dir>`.

The masking view, from `filter/`:

```
go vet ./...
go test ./...
```

The view's tests mount FUSE and skip, saying why, without `fusermount3` or a
`/dev/fuse` the user can open.
