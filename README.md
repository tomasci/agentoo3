# agentoo

An AI system that installs onto a bare Ubuntu server with one command.

Targets **Ubuntu 22.04+** (developed on 26.04), `x86_64` / `aarch64`, headless.
No desktop, and no interactive prompts required beyond one optional question at
the very end — whether to also serve HTTPS on a domain of your own (`--yes`
skips it, and it can always be set up later; see "Your own domain (optional)"
below). Answering it needs a real keyboard reaching the installer — use the
recommended `sudo bash -c "$(curl ...)"` form below, not the piped one.

## Install

### One command, from a bare server

Fresh install or update an existing one — the same command does both:

```
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/tomasci/agentoo3/main/bootstrap.sh)"
```

It installs git, clones (or updates) the repo at `/opt/agentoo`, and runs
`install.sh`. **Prefer this form**: `sudo` runs a *piped* command inside its
own pty and never forwards your keyboard to it, so a plain `curl | sudo bash`
(below) cannot ask the installer's one optional question at the end. This form
gives it a real terminal, so it can.

To pass arguments, add them after the downloaded script text — the first one
becomes that `bash -c`'s own `$0`, so name it anything (`bootstrap` below):

```
sudo bash -c "$(curl -fsSL .../bootstrap.sh)" bootstrap --branch dev --skip upgrade
```

**Your shell is not left in that directory.** Everything afterwards takes an
absolute path — the installer prints these for you, so you can copy them
straight out of its output:

```
sudo /opt/agentoo/install.sh --only ufw
```

Optional, if you would rather type less:

```
sudo ln -sfn /opt/agentoo/install.sh /usr/local/bin/agentoo
sudo agentoo --only ufw
```

The repo URL is baked into `DEFAULT_REPO_URL` at the top of `bootstrap.sh`;
override it with `--repo` or `REPO_URL` to install from a fork.

Still supported, and shorter to type, but **cannot ask questions** — nothing
reaches the installer's stdin this way, so it answers its own prompt with
"skip" and prints the exact command to finish later from a terminal
(`sudo /opt/agentoo/install.sh --only https,summary`):

```
curl -fsSL https://raw.githubusercontent.com/tomasci/agentoo3/main/bootstrap.sh | sudo bash
```

To pass arguments through that form, the script has to arrive on stdin via
`bash -s --`:

```
curl -fsSL .../bootstrap.sh | sudo bash -s -- --branch dev --dir /srv/agentoo --skip upgrade
```

**Preferred on a machine you care about** — fetch, read, then run. Piping a
remote script straight into a root shell means trusting the network and the host
at that instant:

```
curl -fsSLO https://raw.githubusercontent.com/tomasci/agentoo3/main/bootstrap.sh
less bootstrap.sh
sudo bash bootstrap.sh
```

`bootstrap.sh` options: `--repo`, `--branch`, `--dir`, `--force` (discard local
changes), `--no-install` (clone only). Private repos: set `GITHUB_TOKEN` — it is
passed per-invocation so it never lands in `.git/config`.

A partial re-run of just one or two steps (`--only`, `--skip`, `--from`) always
happens from an existing checkout, not through `bootstrap.sh` — see
`sudo /opt/agentoo/install.sh --only ufw` above.

### From an existing clone

```
git clone https://github.com/tomasci/agentoo3.git && cd agentoo3
./install.sh
```

Run as root, or as a user with `sudo` — it authenticates once up front rather
than stalling halfway through an upgrade. It is **idempotent**: re-running skips
whatever is already in place, and re-uses already-generated passwords.

If you switch branches by hand in an existing `/opt/agentoo` checkout (e.g.
`sudo -u agentoo git switch <branch>`) and it fails to replace files that
should have changed, the checkout was updated as root at some point and left
files deep inside it root-owned. Run `sudo chown -R agentoo:agentoo
/opt/agentoo` first, then switch branches again. `install.sh` repairs this
itself on its next run.

## Updating

agentoo tells you when a newer release is out, and can install it.

**The check.** The worker looks, about 30 seconds after it starts and every hour
after that, at a published `version.json` (which one: "Which release is announced",
below), and puts one notification in the bell for each new version. **System → Updates** shows what
it found and has **Check now**, which asks at once. It only reports: it changes
nothing on the box.

**Update now** (the same page) installs the release. It does the same thing a
terminal run would, as root, and cannot be made to do anything else.

```
sudo systemctl start agentoo-update.service         # the same as "Update now"; waits until it finishes
```

### Which release is announced

The check reads the repository and branch the box updates from, so a fork or a
`--branch` install is told about the release it would actually get. The installer's
update step works that out: when `.env` has no `UPDATE_CHECK_URL` line and
`update.conf`'s `REPO_URL` is on GitHub (`https://github.com/you/agentoo3.git`,
`git@github.com:you/agentoo3.git` or `ssh://git@github.com/you/agentoo3.git`), it adds

```
UPDATE_CHECK_URL=https://raw.githubusercontent.com/you/agentoo3/refs/heads/<branch>/version.json
```

(a branch with a slash in it, such as `feature/x`, works as written). It only ever
adds the line: one that is already in `.env`, yours or from an earlier run, is left
alone, and the step warns when it no longer matches what updates follow (delete
the line and run `sudo /opt/agentoo/install.sh --only update` to have it derived
again). For a repository that is not on GitHub nothing is set, the check keeps
reading the project's own file, and the installer's summary says so; set
`UPDATE_CHECK_URL` in `.env` to a URL that serves your `version.json` to follow it.

The services read `.env` when they start, and the update step runs after the
backend one, so a new value is picked up the next time the API and the worker start
(the next update, a reboot, or `sudo systemctl restart agentoo-api agentoo-worker`),
not by the ones already running.

### What "Update now" does

1. **Checks** that it may run. It takes the install lock (waiting for a manual
   install, or another run, to finish; see "The install lock" below), reads
   `/etc/agentoo/update.conf` (it refuses one that anyone but root could have
   written), and refuses a checkout whose `.git` is not a plain directory.
2. **Pins the commit.** Root fetches the branch named in `update.conf` from the
   repository into a mirror that only root can write
   (`/var/lib/agentoo/update/mirror.git`), with nothing the service account can
   write in the way (see "What the button can be trusted with"). The tip of the
   branch in the mirror is the commit to install, whatever the checkout's git
   configuration says, and the version, date and subject it reports are read
   from the mirror. The service account then copies that commit's objects from
   the mirror into the checkout. If the checkout has local changes to tracked
   files, is on another branch, or has commits that are not on the branch, it
   stops here and changes nothing; the UI says which.
3. **Drains the node**: no new agent turn starts and the running ones finish,
   up to 30 minutes (see below).
4. **Fast-forwards the checkout** (`/opt/agentoo`) to the pinned commit, and
   to nothing else.
5. **Checks the files.** As root, immediately before the installer, it compares
   every tracked file in the checkout with the mirror's listing of the pinned
   commit: the bytes must hash to the commit's blob, the executable bit must
   match, and no directory above a file may be a symlink. Anything else, such as
   a forged object, a git filter, or a directory swapped for a symlink, ends the
   run as **refused** (`content_mismatch`) before anything runs: the installer
   is not started, the running services are not touched, the node resumes, and
   the checkout is left as it is (its content cannot be trusted, so it is not
   rolled back through it). Update now looks again the next time. An install that
   never finished gets the same look before it runs again.
6. **Runs `install.sh --yes --skip upgrade`**, non-interactively: dependencies,
   migrations, the three services restarted (the worker only once it is idle),
   the frontend rebuilt.
7. **Verifies**: the API answers with the new version and `agentoo-api`,
   `-worker` and `-telegram` are active; only then is the install recorded.
8. **Resumes** the node, and the queued turns run.

The mirror holds one full copy of the repository's history (on the order of the
size of `/opt/agentoo/.git`, a few megabytes to a few tens of them) and is
refreshed incrementally. It is rebuilt by the next run if you delete it
(`sudo rm -rf /var/lib/agentoo/update/mirror.git`). Everything that arrives in it
is checked by git (`transfer.fsckObjects`), so a repository whose history git
considers malformed (for example commits with a bad date) cannot be mirrored and
the update stops with `fetch_failed`.

What it does **not** do: the `apt` full-upgrade is skipped, so OS updates stay
yours to run (`sudo /opt/agentoo/install.sh --only upgrade`); it never asks a
question, so the optional HTTPS question is only ever asked on a terminal; it
never reboots; and it never takes a repository, branch or option from the
request, because the request is an **empty file** (see "How the UI asks" below).
"Update" always means the tip of the stored branch with this box's stored
settings.

If something fails **before the database migration starts**, the checkout is put
back to where it was and the old services, which were never restarted, carry on
as they were (the UI says "rolled back"). Once migrations have started that is no
longer safe, because only the new code understands the new schema: the checkout
stays on the new version, the UI says the update failed, and running **Update
now** again, or `sudo /opt/agentoo/install.sh`, finishes it. Either way the node
resumes.

### The node drain, and its 30-minute limit

An agent turn can run for minutes, and restarting the worker used to end it
mid-sentence. While an update runs, the node is **drained**: turns, idea prompts
and project setup that are queued wait instead of starting, and new compactions,
Docker actions and editor starts are refused with a `503` whose `code` is
`node_draining` (try again in a few minutes). Running turns finish, and the
updater waits for that for up to `NODE_DRAIN_TIMEOUT` seconds, **1800 by
default**. When the time is up it restarts anyway; a turn that was still running
is cut short and the worker recovers it on its next start, as it always could.

```
NODE_DRAIN_TIMEOUT=600 sudo /opt/agentoo/install.sh     # a manual run: wait 10 minutes at most
NODE_DRAIN=0 sudo /opt/agentoo/install.sh               # a manual run: restart at once, as before
```

The updater takes both from its own environment, so to change them for the UI's
button, add `Environment=NODE_DRAIN=0` (or `NODE_DRAIN_TIMEOUT=600`) with
`sudo systemctl edit agentoo-update.service`. A manual `install.sh` drains too,
and releases the drain however it ends, even when a step fails. If agents ever
stay paused, `backend/README.md` ("Node drain") says how to look and how to
release it.

### The install lock

An install and an update never run at once: both hold
`/run/agentoo/install.lock`, a file only root can open, in a directory only root
can write (`/run` is memory, so whichever of `install.sh` and the updater runs
first creates both again after a reboot). The lock used to be in `/run/lock`,
where any user could create the file first, or hold the lock for good, and the
updater would stop without a word.

While a manual `install.sh` (or another run) holds it, **Update now** waits, and
the UI shows the run as **waiting for the lock**: `status.json` says state
`running`, phase `waiting_for_lock`. It waits up to 30 minutes
(`AGENTOO_UPDATE_LOCK_TIMEOUT`, in seconds; set it with
`sudo systemctl edit agentoo-update.service` like `NODE_DRAIN`). After that the
run ends as **refused** with the code `locked`, saying how long it waited, and
nothing has been changed: run it again when the other one has finished. A manual
`install.sh` waits for 30 minutes too (`INSTALL_LOCK_TIMEOUT=<seconds>` changes that) and
needs `sudo` (or to be run as root) to take the lock at all; without root it
warns that it is not serialising.

### Private repositories

For a repository that needs a token (https on github.com), store one once:

```
UPDATE_GITHUB_TOKEN=github_pat_... sudo /opt/agentoo/install.sh --only update
```

It goes to `/etc/agentoo/update.env`, owned by root, mode 0600, and nowhere else:
not `settings.env`, not the checkout's git config, not a log, not a command
line. The updater hands it to `git` for the one fetch, as an environment
variable, and only for `https://github.com/` repositories. A token you gave
`bootstrap.sh` as `GITHUB_TOKEN` is for cloning only and is not carried over.
Remove the file to stop using one: `sudo rm /etc/agentoo/update.env`.

For a repository reached over **ssh** (`git@github.com:you/agentoo3.git`,
`ssh://...`) with a deploy key, root has to be able to reach it as well: it
fetches the branch itself, as root, with git's own configuration switched off, so
neither the service account's `~/.gitconfig` nor the checkout's `core.sshCommand`
is there to tell it which key to use. (ssh
itself reads `~/.ssh` from the account's entry in `/etc/passwd`, not from
`$HOME`, so root's own `/root/.ssh` is what it finds.) Give it the command that
works:

```
UPDATE_GIT_SSH_COMMAND='ssh -i /home/agentoo/.ssh/deploy_key -o IdentitiesOnly=yes' \
  sudo /opt/agentoo/install.sh --only update
```

It is stored as `GIT_SSH_COMMAND=` in `/etc/agentoo/update.env` (root, 0600, next
to the token if there is one) and used for root's fetch; the service account
only ever copies from the mirror, a local path, and gets neither the token nor
this. It may hold letters, digits, spaces and `. _ / @ : = , ~ + % -`
and nothing else (no quotes, no shell syntax, so no path with a space in it),
because git runs it through a shell, as root. When `update.conf` is first derived
from an ssh origin, the installer copies the checkout's own `core.sshCommand`
there for you, if it has one; it never does that during an update run, and not
when `update.conf` already exists. Root also needs the host's key in its own
`known_hosts`, or `-o UserKnownHostsFile=<file>` in the command: nothing can
answer ssh's "are you sure" question when the updater runs.

### Where updates come from

`/etc/agentoo/update.conf` (root-owned, shell `KEY=VALUE`: `REPO_URL`, `BRANCH`,
`CHECKOUT`, `APP_USER`) is written the first time the installer runs, from the
checkout's `origin` (credentials removed) and its current branch. After that the
installer leaves it alone, and says so if the checkout now disagrees with it.
`bootstrap.sh` states the repository and branch it installed from, so
`--branch dev` moves updates to `dev`. To change it by hand:

```
UPDATE_REPO_URL=https://github.com/you/agentoo3.git UPDATE_BRANCH=main sudo /opt/agentoo/install.sh --only update
```

`update.conf` is readable by everyone, so a credential is never stored in it or
printed: for an https URL everything before the last `@` is dropped (a password
with an `@` in it included); over ssh only a `user:password@` is, so
`ssh://git@github.com/you/agentoo3.git` keeps its `git@`, the one user GitHub
answers. A branch name is stored only if it is made of letters, digits and
`. _ / -`; git allows more (`fix+1`, `issue#42`), and a checkout that happens to be
on such a branch makes the step warn and leave `update.conf` unwritten instead of
stopping the install. Name a branch to follow with `UPDATE_BRANCH` (naming one
that cannot be stored is an error).

Updates follow a **branch**, not a tag. `UPDATE_ENABLE=0` (remembered, like the
other switches) stops the box acting on requests, by disabling
`agentoo-update.path`, and it removes the trigger directory
(`/var/lib/agentoo/update/trigger/`, with any request still waiting in it).
Nothing else under `/var/lib/agentoo/update` is touched: `status.json`,
`installed.json` and the logs stay. The unit and the updater are still installed.
The update check in the bell is a different thing and keeps running: it is part of
the backend, not of the updater. With the trigger directory gone, the API reports that in-app
updates are turned off on this install (or that the updater is not installed)
and how to turn them on, instead of leaving buttons that nothing would pick up:

```
UPDATE_ENABLE=1 sudo /opt/agentoo/install.sh --only update
```

That recreates the trigger directory (owned by the service account, mode 0755)
and enables the unit again.

A box that ran a pre-release build of one-click updates also ran its own check as
`agentoo-update-check.service`, `.path` and `.timer`. The update step disables and
removes those on its next run (the backend's check replaced them); a box that never
had them is not touched.

### How the UI asks

The API is a service with `NoNewPrivileges=true`: it cannot `sudo`, and it never
starts a process. Its only way to ask is to create an empty file,
`update`, in `/var/lib/agentoo/update/trigger/`, the one directory it
may write. A root `.path` unit notices the file and starts a root oneshot that
removes it and runs `/usr/local/libexec/agentoo/agentoo-update`. That script
takes no argument but `run`, never opens the trigger, reads
`update.conf` as data (and only if root owns it and nobody else can write it),
and discards any environment that could point it at another repository. Git runs
as the service account with hooks disabled. An install and an update never run
at once: both hold `/run/agentoo/install.lock` (see "The install lock").

### What the button can be trusted with

The updater installs exactly the commit the configured repository advertises for
the configured branch, and refuses anything else. It does so in two steps, and
neither takes the checkout's word for anything.

*Which commit.* Root fetches the branch into its own mirror, in an empty
environment with no system or global git configuration, and the tip there is the
commit. A `url.<other>.insteadOf` in the checkout's `.git/config`, in the service
account's `~/.gitconfig` or under its `XDG_CONFIG_HOME` cannot make "the tip of
the branch" some other repository, and what is reported about the commit
(version, date, subject) comes from the mirror,
not from the checkout's object store, where the service account can make one
commit read as another (replace refs) or plant any content under any object id.
The service account's own git copies the commit in from the mirror, ignores those
configuration files too (through a scratch repository, so even `.git/config` is
not read), names the checkout's git directory and work tree explicitly (so a
`core.worktree` decoy cannot hide an edited file from the "local changes" check),
and is refused outright if `.git` is a symlink or a gitfile.

*What it contains.* Git writes the work tree from the checkout's object store,
through filters from `.git/config`, so the files are checked too: immediately
before the installer runs, as root, the updater verifies file by file that the
checkout matches the commit root fetched into its own mirror (see step 5 above),
and stops if anything differs. The mirror, its directory and everything in it
are owned by root and nobody else's to write; the updater refuses one that is
not (a symlink, an `objects/info/alternates`, a file the service account could
write).

What it does **not** do is protect root from the service account. The updater
then runs the checkout's `install.sh` as root; the service account owns that
checkout, can still change files *while* the installer runs (the check is of the
moment before it starts), and is in the `docker` group, which is already
root-equivalent on this machine. So the check is not a boundary and the button
adds no new privilege boundary: none should be assumed. Whoever can act as
`agentoo` could already become root without it. What the check does give is that
the commit shown, recorded and installed is the commit the repository advertised,
and not one that something in the service account's own files made look like it.
Only tracked files are checked (not `.env`, `node_modules` or other untracked
files), and a repository that uses `.gitattributes` end-of-line conversion or
filters writes files whose bytes differ from the commit's, which the check
refuses.

### Logs, state, and doing it from a terminal

```
sudo ls -t /var/log/agentoo/update | head        # one <runId>.log per run, the newest 10 kept
sudo journalctl -u agentoo-update -n 100         # and the journal
sudo jq . /var/lib/agentoo/update/status.json    # the latest run: state, phase, error, rollback
sudo jq . /var/lib/agentoo/update/installed.json # the commit last installed in full
```

The log files are readable by the service account too, which is how the UI
shows them. If the UI's button is unavailable, or the updater itself is what is
broken, the same update by hand is:

```
sudo -u agentoo git -C /opt/agentoo pull --ff-only
sudo /opt/agentoo/install.sh --skip upgrade
```

or re-run the one-command install above, which does both.

## Layout

```
bootstrap.sh            curl-able entry point: installs git, clones, runs install.sh
install.sh              orchestrator — parses flags, runs the steps in order
CHANGELOG.md            changelog shown in the app's What's new screen, newest release first (English)
CHANGELOG.ru.md         the same, in Russian
scripts/
  lib/common.sh         logging, dry-run, sudo, apt, env-file, pg_hba.conf, service helpers
  lib/config.sh         every version, package list and path (all overridable)
  00-preflight.sh       OS / arch / privileges / network / disk / RAM checks
  10-system-upgrade.sh  apt update && full-upgrade && autoremove
  20-install-utils.sh   curl, wget, git, build-essential, jq, unzip, ...
  30-install-python.sh  python3 + venv + uv
  40-install-node.sh    Node.js LTS + npm
  50-install-bun.sh     Bun (latest stable)
  55-install-claude-code.sh  Claude Code CLI (signed apt repo)
  60-install-postgres.sh  PostgreSQL + role + database + pgvector
  62-install-redis.sh   Redis, localhost-only, password-protected
  64-install-tailscale.sh Tailscale VPN
  65-install-docker.sh  Docker Engine + Compose v2 (DOCKER-USER firewall, docker group)
  66-install-nginx.sh   nginx on the tailnet (+ tailscale serve for HTTPS)
  68-setup-backend.sh   bun install, OpenAPI spec, migrations, API + worker + Telegram bot
  70-setup-frontend.sh  bun install, generate API client, build, service
  75-setup-updater.sh   one-click updates: the root updater, update.conf and its systemd units
  80-configure-ufw.sh   firewall — runs last, once all ports are known
  90-summary.sh         verify everything and report
  update/agentoo-update the updater itself (installed to /usr/local/libexec/agentoo/)
backend/                Hono API + worker + Telegram bot driving the Claude Agent SDK
frontend/               React + Vite SPA, served by Bun — see frontend/README.md
docker/                 dev/test compose stack for this repo — see docker/README.md
compose.yaml            entry point for that stack (`docker compose up --build`)
library.example/        seed agents/skills/prompts, copied to LIBRARY_DIR on first install
config/  docs/
logs/                   install.log (gitignored)
.state/                 step markers + remembered settings (gitignored)
.env                    generated credentials, mode 0600 (gitignored)
```

Every step script is standalone — `sudo scripts/66-install-nginx.sh` works on
its own, because each sources the shared library itself. The ones that only a
hub or only a node needs start with `step_requires_role`: run on its own on a
box whose role leaves that step out, such a script prints one line and does
nothing (see "Roles" below).

## Usage

From inside the install directory. After a bootstrap install, prefix with
`/opt/agentoo/` — or `cd /opt/agentoo` first.

```
./install.sh --list             # show the steps
./install.sh --dry-run          # print what would happen, change nothing
./install.sh --skip upgrade     # skip the slow full-upgrade
./install.sh --only nginx,ufw   # run just those steps
./install.sh --from postgres    # resume from a step onwards
./install.sh --resume           # skip steps already recorded complete
./install.sh --role node --list # preview what a node install would run
./install.sh -v                 # echo every command
```

If a step fails the script stops, names the step, and prints the exact command
to resume with. Full transcript in `logs/install.log`.

### Roles

agentoo is being split so that one web UI (the **hub**) can drive several
machines (**nodes**), each keeping its own projects, sessions and agents; the
plan is in `docs/hub-and-nodes-plan.md`. The installer already knows the roles,
and `--list` shows which role runs each step.

```
./install.sh --role hub|node|both   # which part of the system this box runs (INSTALL_ROLE does the same)
./install.sh --hub <host|url>       # for a node: where its hub is
```

Both also take the `--role=node` / `--hub=hub.example` form. A value install.sh
refuses is never printed back, so a mistyped `--hub` that carries a password
does not end up in the terminal or in `logs/install.log`.

- `both` is the default and is today's single install: every step. A **hub**
  runs the steps for the web UI and the library (`nginx`, `frontend`, `https`)
  plus the ones every machine needs (`preflight`, `upgrade`, `swap`, `utils`,
  `bun`, `postgres`, `tailscale`, `update`, `ufw`, `summary`). A **node** runs
  those shared steps plus the ones for the agents and everything they run
  (`python`, `node`, `claude`, `playwright`, `redis`, `docker`, `backend`).
- **Only `both` installs in this release.** A real run with `--role hub` or
  `--role node` stops before it does anything and says that role arrives with
  the hub/node split. `--list` and `--dry-run` work with them, so you can see
  exactly what each would install: `./install.sh --role node --list` marks the
  steps a node leaves out, and `./install.sh --dry-run --role hub` walks the hub's
  steps without changing anything.
- The role is remembered at the start of every real run (in
  `.state/settings.env`, like the other remembered settings), so a plain
  re-run, `--resume` or the one-click updater keeps it, even after a run that
  failed part-way. An existing install is `both`, and nothing about it changes.
  Only the same role, or hub to both, can replace the remembered one; any other
  change stops with a message naming both roles. A dry run only warns where a
  real run would refuse, so a role can still be previewed on a box that already
  has another. The installer never asks which role to use.
- With a role, `--only` a step outside it is an error, like a misspelt step
  name; `--skip` of one does nothing; `--from` may name one and starts at its
  place in the order, running the steps of the role after it.
- `--hub` takes a host name, an IP address or an `http://` / `https://` URL,
  with an optional `:port` and no spaces, credentials or path; the environment
  variable `HUB_URL` does the same. It is checked on every run, shown by
  `./install.sh --dry-run --role node --hub hub.example.ts.net`, and remembered
  as `HUB_URL` by a real node install, which this release cannot do yet. For the
  other roles it is checked and then ignored, with a warning.

## Backend

Three services. A Claude session outlives any HTTP request, so there are two for
that: `agentoo-api` (Hono, REST + SSE) and `agentoo-worker` (project setup,
Claude sessions). Restarting the API never kills a running agent. The third,
`agentoo-telegram`, is the optional Telegram bot (see "Telegram" below); it runs
from the start, and does nothing until you configure it in the UI.

Re-running the installer restarts all three, but it no longer cuts a running
turn short to do it. Before it migrates the database and restarts the worker
(the one service that runs agent turns), it **drains** the node: no new agent
turn, idea prompt or project setup starts, and the ones already running finish.
It waits up to `NODE_DRAIN_TIMEOUT` seconds for that (1800, thirty minutes); if
a turn is still running then, it restarts anyway, and `turn-reconcile.worker.ts`
recovers whatever was cut short on the worker's next start. Queued work waits
and resumes when the API is answering again. `NODE_DRAIN=0` goes back to
restarting at once. A box with no worker yet (a first install) has nothing to
drain, and a checkout too old to have the drain command is restarted as it
always was, with a warning. See "Updating" for the details, and
`backend/README.md` ("Node drain") for how it works.

Right after migrations, this step also records the install for the frontend's
"What's new" screen (`bun run mark-install`, `GET`/`POST /api/whats-new`) —
system-wide, not per-browser, so every operator sees the changelog once and it
stays closed once anyone dismisses it. A failure here only logs a warning; it
never fails the install.

Agents and skills are markdown in `LIBRARY_DIR`, marked `role: orchestrator` or
`role: subagent` so you can see which drive a session and which are only reached
by delegation. Every orchestrator is composed against the shared method in
`prompts/orchestration-method.md` — how to plan, split, brief and verify — so an
agent file only has to say what is true of that agent. Two guarantees get the
last word: delegate the work rather than do it, and run to completion without
stopping to ask. Claude Code's own delegation safeguard never applies to a
custom system prompt, so without this an orchestrator has no policy at all.

The seeded library is a working roster rather than a demo: `orchestrator` leads
the team and `global` works alone, with `architect` deciding the shape of a
structural change, `planner` turning an agreed goal into ordered tracks,
`backend-dev` and `frontend-dev` implementing either side of the API, and
`tester` establishing by execution whether the result holds. Only the
implementers can write; the two planning roles are read-only, and `tester` owns
test files but never the code under test — so the agent that wrote a change is
never the one who certifies it.

None of them mentions a stack, a command or a teammate. The library is global
and an agent is reused across projects, so anything project-specific in a prompt
would be wrong everywhere else; the project speaks for itself through its
`CLAUDE.md` and its assigned skills. The one list an orchestrator cannot read
off the repository — who is on its team — is composed into the prompt at session
start from that project's own selection, so a roster is never stale and never
names an agent the project did not assign.

Projects live one-per-directory under `PROJECTS_DIR`, each session on its own git
worktree and branch. Details and the private-repo recovery flow:
`backend/README.md`.

## Sessions

Open a project to manage its sessions. Each session takes its own git worktree
and branch, so two can run against one project without colliding — a project
that is not a git repository falls back to a shared checkout, which the UI
labels rather than hiding.

**Nothing runs in a session yet.** Creating one reserves a worktree, a branch,
an orchestrator and a spend cap. Driving the Agent SDK in it and streaming the
output back is the next piece of work.

## SSH keys

Generate ed25519 deploy keys for private repositories from the UI, copy the
public half, test it against the host, and select it when adding a project — or
change it later on the project card, since the key is the thing you most often
discover you got wrong.

Worth knowing: **SSH is never anonymous.** GitHub and GitLab require a key even
for a *public* repository, so an ssh remote fails without one regardless. When a
clone fails, the recovery panel offers three routes — attach a key, switch the
remote to https (which needs no credential for a public repo), or clone it by
hand and press check again. Keys
are passphraseless and there is no ssh-agent — `backend/README.md` explains why
neither is an oversight. The private key never leaves the server: no API response
contains it.

## Attachments

Session-scoped file uploads live under `ATTACHMENTS_DIR` (default
`attachments/` in the repo root), sharded two levels deep by session id —
`sessions/<aa>/<bb>/<session-id>/uploads/` — so the directory never becomes one
flat pile of session folders. It is **0700**, owned by the service account,
unlike the 0755 data directories above it: this one holds user-uploaded data,
and nginx (running as `www-data`) has no business reading it. Deleting a
session deletes its files along with it.

An hourly reconciliation job compares the database against what is actually on
disk and surfaces four anomaly classes on the System tab's **Storage** page: an
orphan blob (file with no row), a dangling row (row with no file), an orphan
session directory (no matching session in the database), and a checksum
mismatch (file changed underneath its row). Only orphan blobs older than the
grace period (`ATTACHMENTS_GC_GRACE_MS`) are deleted automatically; the other
three are surfaced for a human to look at rather than corrected on their own.

There is no filesystem quota here — no separate volume and no quota tooling on
this host — so `ATTACHMENT_MAX_BYTES`, `ATTACHMENTS_SESSION_MAX_BYTES` and
`ATTACHMENTS_TOTAL_MAX_BYTES` are the only cap on how much a runaway upload can
write. The backend setup step warns when `ATTACHMENTS_DIR` ends up sharing a
filesystem with Postgres's data directory; if that risk matters to you, mount
it on its own filesystem or set an XFS/ext4 project quota.

## Backups

The worker backs the database up on its own: a `pg_dump --format=custom` once
a day at **02:30 UTC**, and once more whenever it starts and finds the newest
backup over 24 hours old (a box that was down at 02:30, or was just
installed). The 02:30 run skips itself if the newest backup is under an hour
old. Ages come from the file names, and one named over 5 minutes in the
future (the clock was ahead when it was written) never counts as recent;
every run logs a warning naming it. Either run is retried twice if it fails,
5 and then 10 minutes later, unless pg_dump is missing or older than the
server, or the disk is too full (below). Each dump lands in `BACKUPS_DIR`
(default `backups/` in the repo root, `/opt/agentoo/backups`) as
`agentoo-<UTC start time>.dump`, e.g. `agentoo-20261015T023000Z.dump`. The
directory is **0700** and each file **0600**, owned by the service account,
since every file is a full copy of the database. A dump is written as
`<name>.partial` and renamed only once pg_dump succeeds, so a file with a
backup's name is always complete. A `.partial` left by a dump that died with
its process (a crash, a reboot) is deleted at the start of the next run.

Before dumping, a run checks the filesystem `BACKUPS_DIR` is on. If the dump
would leave less than 10% of it or 2 GiB free, whichever is larger, the run
refuses (`DATABASE BACKUP FAILED ... not enough free space`) and is not
retried. The dump's size is estimated from the newest backup, or from the
database itself when there is none. On a stock install that disk also holds
Postgres's data and WAL, and Postgres stops when it fills.

The newest `BACKUP_RETENTION_COUNT` (default 5) are kept. Older ones are
deleted only after a new backup has succeeded, so a run of failures never
eats into the ones you already have. A backup named in the future is neither
counted nor deleted; remove it by hand once you no longer want it.
`BACKUPS_ENABLED=false` turns the schedule off. A failure never stops the
worker; it is logged as `DATABASE BACKUP FAILED`, together with how old the
newest surviving backup is:

```
journalctl -u agentoo-worker | grep -i 'database backup'
```

pg_dump refuses to dump a server newer than itself, so the `pg_dump` on the
worker's `PATH` has to be at least the server's major version. The installer's
Postgres packages bring a matching one; if they ever drift apart, the log says
which `postgresql-client-N` to install.

These are database backups only. Project checkouts (`projects/`),
attachments, the library, ssh keys and `.env` are not in them, and the dumps
sit on the same disk as the database they protect, so copy `BACKUPS_DIR` off
the box if that disk is what you are worried about.

**By hand**, e.g. before something risky. It is the same code the schedule
runs, with the same directory, naming, lock and retention, and it prints the
file it wrote. It needs the install's `.env`, which only root can read, so
systemd starts it the way it starts the services, as the service account:

```
sudo systemd-run --uid=agentoo --gid=agentoo --working-directory=/opt/agentoo/backend \
  -p EnvironmentFile=/opt/agentoo/.env --wait --pipe --quiet bun run backup
```

**Restoring** replaces the whole database with the dump, so anything written
since it was taken is gone. Take a backup by hand first if the current state
might still be wanted. From a root shell, since the dumps are readable only
by the service account and root:

```
sudo -i
# 1. Stop all three services: each would keep writing while the database is
#    replaced, and their open connections hold locks the restore waits on.
systemctl stop agentoo-telegram agentoo-worker agentoo-api
ls -l /opt/agentoo/backups/           # pick one: names are the UTC time each dump started
# 2. Restore, as postgres.
sudo -u postgres pg_restore --clean --if-exists --single-transaction -d agentoo \
  < /opt/agentoo/backups/agentoo-20261015T023000Z.dump
# 3. Run the migrations, as the app does. After every restore, even a dump of
#    the same version: see below.
systemd-run --uid=agentoo --gid=agentoo --working-directory=/opt/agentoo/backend \
  -p EnvironmentFile=/opt/agentoo/.env --wait --pipe --quiet bun run db:migrate
# 4. Start them again.
systemctl start agentoo-api agentoo-worker agentoo-telegram
```

Run pg_restore as `postgres`, not as the app's own role: the dump re-creates
the `vector` extension, which belongs to the superuser, and as the app role
pg_restore stops at exactly that. `--single-transaction` makes it all or
nothing: a restore that fails partway leaves the database as it was. The same
command restores onto a fresh install, once the installer has created the
role and the database.

Step 3 is not optional. `--clean` drops and re-creates only what the dump
contains. A dump taken before migration 0015 (the bulk-delete guard) brings
its tables back without the guard's triggers, but the guard's functions,
which the dump knows nothing about, stay; the migrations table comes back
from the dump too, so `db:migrate` runs 0014 and 0015 again and puts the
triggers back. Both migrations are written to be re-run over that state. A
dump from the current version has nothing left to apply, and migrate is a
no-op. The guard itself never gets in the restore's way: `--clean` drops each
table outright, a `DROP TABLE` fires no DELETE or TRUNCATE trigger, and the
triggers come back after the rows are loaded.

If a dump from an older agentoo version will not restore over a newer
database (say a later version added a table that references one in the dump,
so `--clean` cannot drop it; with `--single-transaction` nothing has changed),
restore it into an empty database instead, then run step 3 to bring it up to
date:

```
sudo -u postgres dropdb agentoo
sudo -u postgres createdb -O agentoo agentoo
sudo -u postgres pg_restore --single-transaction -d agentoo < /opt/agentoo/backups/<file>.dump
```

Restoring is tested against throwaway clusters:
`backend/tests/db-backup-db.test.ts` restores one of the job's own dumps with
this exact command into a brand-new server, and over the populated database it
came from followed by step 3, with the guard live throughout, and
`backend/tests/migrate-after-restore.test.ts` covers step 3 after a dump from
before 0014 and 0015.

## Frontend

Built and run as a service by step `frontend`: `bun install --frozen-lockfile`,
`bun run build`, then a systemd unit (`agentoo-frontend`) serving `dist/` with
Bun on `FRONTEND_PORT`. Production build, not a dev server.

nginx proxies `/` to it, so a fresh install stops returning 502. `/api/` still
502s until the backend exists — that is expected, and the placeholder UI says so
rather than looking broken.

The projects page is live. A project starts by cloning a repository, adopting a
folder from the sources directory, or as a new empty git repository. Folders are
picked from a list rather than typed — adoption is restricted to `SOURCES_DIR`,
and ones already in use are shown as taken — with the path to copy into shown
alongside for anyone placing a project there by hand.

The API client is generated from the backend's OpenAPI document with kubb —
neither the spec nor the generated client is committed, so the client always
matches the backend running on that machine. The installer generates it, and so
do the git hooks via `scripts/gen-api-client.sh`, since a session's fresh
worktree starts without one. Stack and layout: `frontend/README.md`.

## Docker

Step `docker` installs Docker Engine + the Compose v2 plugin from the official
apt repo — falling back to a known codename, then to Ubuntu's own `docker.io` +
`docker-compose-v2` if download.docker.com has none for this release yet — so
the per-project Docker page (`backend/README.md`'s "Docker" section) has a
daemon to talk to. `APP_USER`, and the account that invoked the installer under
`sudo` if different, are added to the `docker` group.

**Docker bypasses ufw.** It inserts its own iptables rules ahead of ufw's, in a
`DOCKER-USER` chain ufw does not manage (`/etc/default/ufw` has
`MANAGE_BUILTINS=no`), so a published container port would otherwise be
reachable from every interface — the public one included, on a box where
nothing else is. The step installs `/usr/local/sbin/agentoo-docker-firewall`
and a `docker.service.d` drop-in that re-applies it after every daemon
(re)start, narrowing `DOCKER-USER` by **source address** — the tailnet plus the
private ranges a LAN is drawn from (`DOCKER_TRUSTED_SOURCES`) — rather than by
interface, because a single-NIC host's public and LAN addresses usually share
one interface; filtering by interface would either drop the LAN promise or fail
to close the actual hole. `80-configure-ufw.sh` only *calls* that script
(idempotent self-heal) and reports its state — it never authors the rules
itself, so a host stopped partway between `--only docker` and `--only ufw`, or
run with `--skip ufw`, is never worse off than before the docker step ran.

A container run with `network_mode: host` bypasses Docker's own networking (and
`DOCKER-USER`) entirely — it is governed by ufw like any other process on the
host, not by this chain.

**Group membership only affects processes started after the change.** A
service that was already running when `usermod -aG docker` ran keeps its old
group list until it restarts — the step restarts `agentoo-api`,
`agentoo-worker` and `agentoo-telegram` itself when their group changes, but a
shell you already had open needs `newgrp docker` or a fresh login to see it.

```
DOCKER_ENABLE=0 /opt/agentoo/install.sh --only docker     # skip; never uninstalls Docker
DOCKER_FIREWALL=0 /opt/agentoo/install.sh --only docker   # install Docker, leave DOCKER-USER alone (not sticky)
```

That daemon is what the per-project Docker page drives. This repo also ships a
compose stack *of its own* for development — a different thing, and the one to
reach for when testing agentoo itself rather than a project it hosts: see
`docker/README.md`.

That same daemon is also what a session's own **Editor** (per-session
code-server, `backend/README.md`'s "Editor" section) runs on. It publishes no
port of its own — `--network none`, reached only through this app's own `/api`
proxy over a unix socket — so nothing new is exposed on the network by turning
it on; the `DOCKER-USER` firewall rules above have nothing to do with it.
Browser features that need a secure context (webviews, clipboard) inside the
editor still need HTTPS, which on a tailnet-only deployment means serving over
`tailscale serve` — see "Serving over Tailscale" below.

## Claude Code

This is the SYSTEM install, used only for `claude setup-token` and `claude
doctor` (see "The service account" below for why the app itself does not need
it). Anthropic's native installer updates itself in the background — on a
laptop where something runs `claude` interactively. Nothing on this server
ever invokes the system CLI, so that background update never fires here.
What keeps it current instead is re-running this step, which converges to the
configured channel (or pinned version) every time rather than only on a fresh
box — the same policy every step here follows (see `scripts/lib/config.sh`),
and exactly what already happens each time you run

```
sudo bash -c "$(curl -fsSL .../bootstrap.sh)"
```

The native install is per-user (`~/.local/bin/claude`), so the step runs it as
the deploy user rather than root — provisioning runs as root, and a root-owned
install would sit in `/root` where the account running the app cannot see it.
Because a home directory is on nobody's PATH but its owner's login shell, the
step also symlinks `/usr/local/bin/claude` to it — which *is* on systemd's
default PATH — and adds `~/.local/bin` to the user's `.bashrc`.
`~/.local/bin/claude` is not a launcher wrapping some other versioned binary;
it is itself a symlink straight into `~/.local/share/claude/versions/<ver>`,
repointed in place by each upgrade — and the `/usr/local/bin` link is re-created
from scratch on every run rather than assumed to still be correct, so it keeps
resolving to the current version without needing indirection of its own.
`CLAUDE_CODE_SYMLINK=0` disables the second link.

Note that installing as `root` puts the binary under `/root`, which is mode
`0700` — reachable by root, but not by a service running as another user.

```
CLAUDE_CODE_CHANNEL=latest ...        # every release, instead of ~1-week-old stable
CLAUDE_CODE_INSTALL_METHOD=apt ...    # system-wide from Anthropic's signed apt repo
CLAUDE_CODE_VERSION=2.1.89 ...        # pin a version
```

### The service account

The API and worker run as a dedicated non-root account, `agentoo`, created by
the installer. This is not tidiness — Claude Code **refuses to run with
permissions bypassed as root**:

```
--dangerously-skip-permissions cannot be used with root/sudo privileges
```

Every session would fail at startup. The one-command install runs as root on a
fresh VPS, so this is the normal case rather than an edge one, and the installer
picks a service account whenever it would otherwise have used root. Set
`APP_USER=someone` to choose a different one.

Re-running the installer on an existing root-owned install migrates it: it
creates the account, reassigns `projects/`, `sources/`, `library/` and the
checkout, rewrites the units and restarts.

The agent binary itself comes from the SDK, which ships a per-platform CLI in
`node_modules`, so the service account does not need its own Claude Code
install — verified by running the SDK with `claude` absent from `PATH`. The
system-wide install is still what you use for `claude setup-token`.

### Authenticating on a headless server

Claude Code has no credential after install and cannot make requests until you
give it one. Pick **one** of the two options below.

**Option A — Claude subscription** (Pro, Max, Team, or Enterprise).
`claude setup-token` mints a **one-year** OAuth token. It opens a browser, so
run it on your laptop, not the server:

```
claude setup-token
```

Copy the token it prints — it is not saved anywhere — then on the server:

```
echo 'CLAUDE_CODE_OAUTH_TOKEN=paste-token-here' | sudo tee -a /opt/agentoo/.env >/dev/null
```

This token can only make model requests: no Remote Control sessions and no
claude.ai connectors. Locally configured MCP servers still work. It is also not
read in [bare mode](https://code.claude.com/docs/en/headless) (`--bare`) — use
an API key there.

**Option B — Console API key** (pay-as-you-go API billing). Create one at
[platform.claude.com](https://platform.claude.com), then:

```
echo 'ANTHROPIC_API_KEY=sk-ant-...' | sudo tee -a /opt/agentoo/.env >/dev/null
```

**Then load it.** `.env` is only a file — nothing sources it automatically. For
an interactive shell:

```
set -a; . /opt/agentoo/.env; set +a
claude --version && claude doctor
```

For the service that will run the app, point the unit at it instead of exporting
anything:

```
EnvironmentFile=/opt/agentoo/.env
```

Confirm which credential is active at any time:

```
sudo /opt/agentoo/install.sh --only claude
```

It reports the variable it found and where it came from, without printing the
value. If both are set, precedence is `ANTHROPIC_AUTH_TOKEN` >
`ANTHROPIC_API_KEY` > `CLAUDE_CODE_OAUTH_TOKEN`.

Interactive login over SSH also works — run `claude` and paste the code from
your browser back into the terminal — but a token survives reboots and
redeploys, so prefer it on a server.

Claude Code asks for 4 GB RAM; the step warns below that but does not fail.

## Serving over Tailscale

By default there is no certbot and no Let's Encrypt. The system is reached over
Tailscale, and WireGuard already encrypts every byte between client and host,
so plain HTTP on `tailscale0` is not traffic in the clear. (Certbot enters the
picture only if you opt into a domain of your own — see "Your own domain
(optional)" below — and even then only for that domain's certificate, never for
the tailnet.)

nginx runs after Tailscale so it can pick up the node's identity, and the site's
`server_name` is filled in automatically:

```
OK    Detected tailnet identity: agentoo.tailnet-abc.ts.net 100.79.119.5 fd7a:...
```

Reach it at `http://<magicdns-name>/` or `http://<tailnet-ip>/`. The installer
prints both, from the tailscale step, the nginx step, and the final summary:

```
OK    MagicDNS name: agentoo.tailnet-abc.ts.net
OK    Reachable on the tailnet at:
    http://agentoo.tailnet-abc.ts.net/
    http://100.93.193.37/
```

If Tailscale has not joined yet, the site is a catch-all — re-run `--only nginx`
afterwards and it fixes itself. If no MagicDNS name appears, enable MagicDNS in
the tailnet admin console under DNS.

Plain HTTP is not a downgrade here: the tailnet is WireGuard, so the traffic is
already encrypted end to end. Do not point a public domain at a `100.x` address
expecting a CDN to proxy it — that range is CGNAT and unroutable from the
internet, so Cloudflare and friends physically cannot reach it.

For a browser padlock, `tailscale serve` publishes nginx over HTTPS on the
MagicDNS name with a certificate Tailscale provisions and renews. It is on by
default (`TAILSCALE_SERVE=0` disables it) and needs **HTTPS Certificates**
enabled for the tailnet in the admin console under DNS. If that is off, the step
says so and leaves nginx serving plain HTTP.

Set `NGINX_DOMAIN` only to override the detected name with a domain of your own.
(That just changes nginx's `server_name` on the tailnet listener — it does not
get you a browser-trusted certificate. For that, see the next section.)

### Your own domain (optional)

At the end of an install, if a real terminal is reaching the installer (see
the recommended `sudo bash -c "$(curl ...)"` install form above — a plain
`curl | sudo bash` cannot get you this prompt) and you didn't pass `--yes`,
the installer asks for a domain to serve over HTTPS. Answer with a domain you
control that is on Cloudflare, and it will:

1. Ask for the Let's Encrypt account email and a Cloudflare API token.
2. Look up which Cloudflare zone covers the domain, to make sure the token
   actually covers it.
3. Make sure the domain's DNS **A** record points at this node's Tailscale
   IPv4 — **DNS-only** (Cloudflare's orange-cloud proxy off), never proxied.
   The installer creates the record if there is none, and only repoints an
   existing single A record when it already looks like its own to begin with
   (Tailscale's own address range, a private/local IP, or carrying the
   installer's own comment). Anything else — including someone else's
   proxied, publicly-reachable site — is left alone with a warning; the
   certificate is still issued either way, since DNS-01 doesn't need this
   record at all.
4. Get a certificate from Let's Encrypt via certbot's Cloudflare DNS-01
   plugin — nothing is exposed to the public internet to prove ownership,
   because the challenge is answered over the Cloudflare API, not by
   serving a file or a port.
5. Have nginx terminate TLS on port 443 for that domain and 301-redirect
   its plain HTTP.

The Cloudflare **API token** needs only **Zone → DNS → Edit**, scoped to the
one zone that covers your domain — never the account-wide Global API Key. It
is stored at `/etc/letsencrypt/<app>-cloudflare.ini` (root, mode 0600), never
in the settings file the installer otherwise remembers choices in, because
certbot's renewal timer needs it again later.

Creating that token takes about a minute, and the installer's own prompt walks
through the same steps right before asking for it:

1. Open https://dash.cloudflare.com/profile/api-tokens
2. Create Token -> "Edit zone DNS" template -> Use template
3. Permissions: leave Zone · DNS · Edit as it is
4. Zone Resources: Include · Specific zone · the zone that covers your domain
5. Continue to summary -> Create Token -> copy the token (Cloudflare shows it
   only once)

Answered `--yes` or ran the piped `curl | sudo bash` form and skipped the
question? Set it up any time, from a terminal:

```
sudo /opt/agentoo/install.sh --only https,summary
```

The host itself stays tailnet-only either way: this only opens port 443, and
only for nginx to terminate TLS on the one domain you configured — nothing
else about the firewall or the tailnet posture changes. Once a custom domain
takes over port 443, `tailscale serve` is turned off (tailscaled and nginx
cannot both hold that port), so `https://<name>.ts.net/` stops answering; the
plain `http://` tailnet URLs keep working exactly as before. Your hostname
will appear in public Certificate Transparency logs, as it would for any
publicly-trusted certificate.

Only Cloudflare DNS is supported (the DNS-01 plugin is Cloudflare-specific).

```
# unattended (also works non-interactively with --yes)
HTTPS_DOMAIN=ai.example.com HTTPS_EMAIL=you@example.com \
  CLOUDFLARE_API_TOKEN=... /opt/agentoo/install.sh --only https

# change to a different domain (reuses the stored token unless a new one is given)
HTTPS_DOMAIN=new.example.com /opt/agentoo/install.sh --only https

# disable (certificate and DNS record are left in place; the step prints
# a `certbot delete` hint if you want to remove the certificate too)
HTTPS_DOMAIN=none /opt/agentoo/install.sh --only https

# forget the answer and be asked again next time
HTTPS_DOMAIN= /opt/agentoo/install.sh --only https
```

Fully idempotent: a later re-run, either install form, neither re-asks about a
domain that is already configured (or already disabled with `none`) nor undoes
any of this — it just confirms the certificate, the DNS record and nginx still
agree, and quietly fixes anything that has drifted.

Left on disk once configured: the Cloudflare credentials file above, a certbot
deploy hook at `/etc/letsencrypt/renewal-hooks/deploy/<app>-reload-nginx` (reloads
nginx after every renewal), and the certificate itself under
`/etc/letsencrypt/live/<your-domain>/`.

## Telegram (optional)

Drive sessions from your phone. agentoo has a Telegram bot, configured entirely
in the web UI under **System → Telegram** — a bot token, an on/off switch, an
app link (the public base URL of agentoo) and an allowlist of numeric Telegram
user IDs. There is nothing to set in `.env` and nothing for the installer to ask
(`TELEGRAM_API_BASE_URL` exists for development and tests, to point the bot at a
fake Telegram; leave it unset, because whatever host it names is sent the bot
token).

In the bot's private chat, Telegram's topics ("threads") give each agentoo
session its own topic:

- `/new [title]` picks a project and an agent (it does not ask if the library
  has only one) and creates a session with its topic; `/sessions` opens one of a
  project's ten most recent sessions in a topic; `/help` lists the commands.
- Text, photos and files in a topic go to that session (files up to 20 MB, and
  an album is one prompt). `/auto`, `/code` and `/talk` switch the topic's mode
  (Auto picks Code or Talk per message; Talk only answers), `/stop`
  interrupts the turn, `/app` opens that session in the app, and any other
  `/command` is passed to the agent as your message. A session with no title is
  named after your first message.
- While a turn runs, one status message in the topic is edited as the agent
  works: how long it has been going, its plan (`3/7`, with the percentage of
  that list and the step in progress), the helper agents it started and what
  each is doing, background commands, what it was last thinking, and its recent
  steps. It has a **Stop** button that interrupts the turn, and if you write in
  the topic meanwhile it moves down below your message. When the turn ends it
  becomes a summary (how long, how many agents and steps, and the full list of
  steps folded away under a tap), and the final answer arrives as its own message,
  with "Open in app" and mode buttons. A message you send meanwhile does not hold
  the first answer back, and a new status message opens for the next turn. A turn
  that stopped or failed says so first, with the reason when there is one. The
  thought line can be turned off with **Show agent thoughts** on **System →
  Telegram**.
- Renaming a session renames its topic. Deleting a session leaves a notice in
  its topic, which stays for you to delete. After downtime the bot sends the
  last three answers it missed, marked as sent while it was offline.
- The chat's bottom-left button is either agentoo itself as a Telegram Mini App
  (the default, once the app link is set) or Telegram's command menu; choose on
  **System → Telegram**. Telegram allows only one of the two, so with the command
  menu chosen, `/app` (listed in it) opens agentoo, and in a topic it opens that
  session.

**Auto-linking new sessions.** Each Telegram ID on the allowlist can switch on
**Auto-link new sessions** (on **System → Telegram**, off by default): the bot
then opens a topic in that person's chat for every session created after they
switched it on, whether it was started in the web UI, in Telegram or by an idea
handoff. Sessions that already existed are never linked, so switching it on
brings in nothing old, and switching it off keeps the topics it made. A second
option, **Include sessions started by automations**, is off by default, so a busy
schedule does not open a topic per run. A topic appears about 15 to 20 seconds
after the session is created (the bot waits a moment so it can tell where a
session came from), and sessions created while the bot was down are linked when it
comes back. Someone who blocked the bot, or never pressed Start, is skipped.

Compacting a session never moves its topic: the compacted session is a new one and
the old one stays usable. In a chat where the old session has a topic, someone who
auto-links gets a topic for the new session too, and the two topics link to each
other ("Compacted into a new session →", "Continued from →"). Someone who does not
gets a note in the old topic with an **Open compacted session here** button, which
makes the topic when tapped.

**Setup**

1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token.
2. In agentoo, open **System → Telegram** and paste the token.
3. Add your numeric Telegram user ID to the allowlist. The page links to
   **@userinfobot**, which tells you yours.
4. Set the app link to the `https` address of agentoo that your phone can reach:
   `https://<name>.ts.net` if `tailscale serve` is on, or your own domain (see
   above). It must be `https`.
5. Turn it on, open the bot in Telegram and press **Start**.

**Security.** Anyone in the allowlist can run agents on this server, which is
equivalent to shell access. Add only people you would give an SSH login. When the
allowlist changes, the users already on it are told in Telegram which IDs were
added or removed.

**Reaching it.** The bot only makes outbound requests (long polling to
Telegram), so nothing is exposed to the internet and no firewall rule changes.
The Mini App is different: it is agentoo's own web page, so it opens only on
devices that can reach this server. On a Tailscale-only install, turn Tailscale
on on the phone first. The bot's chat works either way. nginx allows
web.telegram.org to frame agentoo (`Content-Security-Policy: frame-ancestors`),
which the Mini App needs in Telegram Web; every other site stays unable to.

**Threaded mode.** The bot turns on topics, the topic sidebar and the switch
that stops people creating topics themselves when it starts (Bot API 10.5,
`setMySettings`). If your Telegram client is too old to show topics, enable
**Threaded Mode** in the @BotFather Mini App under Bot Settings → Threads. Per
Telegram's Bot Developer Terms §6.2.6, topics in private chats add a 15% fee on
Telegram Stars purchases in that bot, which does not apply here: this bot sells
nothing.

**When it does not answer.** The page shows what the bot last reported (idle,
running, conflict or error). If it says the bot process isn't running, check
`systemctl status agentoo-telegram` and `journalctl -u agentoo-telegram -n 50`.
The state `conflict` means another process is polling the same token — Telegram
allows one — usually a dev stack with the token saved in it; stop that one or
give it a bot of its own. More in `backend/README.md`.

## What gets exposed

The firewall runs **last**, deliberately, so every port is known by then.
Nothing is published on the public interface except a way in.

| Port | Reachable from | Why |
|---|---|---|
| SSH (detected, usually 22) | tailnet only, once Tailscale is up | rate-limited with `ufw limit` while still public |
| 41641/udp | anywhere | Tailscale WireGuard — this is what makes the rest reachable |
| 80 (nginx), backend 8000, frontend 3000 | **`tailscale0` only** | the app is served over the tailnet |
| 443 (nginx) | **`tailscale0` only** — unless a custom domain is configured, in which case nginx alone terminates TLS there for that one domain | see "Your own domain (optional)" above |
| PostgreSQL 5432, Redis 6379 | **nothing** — loopback only | never exposed |

80 and 443 are **closed** on the public interface. Set
`UFW_PUBLIC_PORTS="80/tcp 443/tcp"` to publish the site to the internet instead.

The Telegram bot listens on nothing: it polls Telegram outbound, so it adds no
row to this table (see "Telegram (optional)" above).

PostgreSQL and Redis bind to `127.0.0.1`. Redis also gets a generated password —
that stops a local process, or an SSRF bug in the app, from talking to it
unauthenticated.

PostgreSQL's unix socket asks the app's role for its password too. Ubuntu's
default `pg_hba.conf` lets an OS account log in over the socket as the
database role of the same name with no password at all (`peer`), and the
services, so every agent session and everything it runs, are the `agentoo`
account. `scripts/60-install-postgres.sh` puts a marked rule
(`# >>> agentoo managed: socket auth >>>`) right after
`local all postgres peer`, so a `psql`, `pg_dump` or database driver started
with no host gets "no password supplied" instead of the live database. The app
never connects that way (it uses `DATABASE_URL`, over TCP), and the
superuser's own peer login is untouched: `sudo -u postgres psql agentoo` is
how to get a shell on the database. An existing install picks the rule up on
its next `sudo /opt/agentoo/install.sh` (or `--only postgres`), which also
re-hashes the role's password as SCRAM-SHA-256 should it still be stored as
md5.

### SSH and the VPN

`UFW_TAILSCALE_ONLY` decides whether SSH stays on the public interface. It
defaults to `auto`, which resolves against reality rather than intent:

| Value | Behaviour |
|---|---|
| `auto` (default) | Lock SSH to `tailscale0` **when Tailscale is verified connected**. When it is not, leave SSH public and say so — a half-provisioned host is never stranded. It locks down by itself on the next run. |
| `1` | Always. **Refuses** and fails the step while Tailscale is down, rather than risk a permanent lockout. |
| `0` | Never. SSH stays public, rate-limited. |

So on a fresh box with `TAILSCALE_AUTHKEY` set, everything ends up VPN-only in
one pass. Without a key, you keep a public SSH way in to finish joining the
tailnet, and the next run closes it.

Before cutting a session that arrived over a public address, the step warns and
asks. `--yes` accepts the disconnect; `UFW_TAILSCALE_ONLY=0` keeps SSH public.

Changing `UFW_PUBLIC_PORTS` is reconciled, not just added to: a port dropped
from the list is actually closed on the next run. Only rules the installer
created (tagged with its own comment) are ever removed, so anything you added by
hand with `ufw allow` survives untouched.

## Configuration

`scripts/lib/config.sh` holds every knob, and each one reads from the
environment first, so nothing needs editing to change a value:

Shown with the absolute path, since after a bootstrap install you will not be
inside the directory. Drop the prefix if you are.

```
NODE_MAJOR=22 /opt/agentoo/install.sh --only node
BUN_VERSION=1.1.38 /opt/agentoo/install.sh --only bun
INSTALL_UV=0 /opt/agentoo/install.sh

# unattended tailnet join (create a reusable auth key in the Tailscale admin)
TAILSCALE_AUTHKEY=tskey-auth-... /opt/agentoo/install.sh --only tailscale

# override the auto-detected tailnet server_name
NGINX_DOMAIN=ai.example.com /opt/agentoo/install.sh --only nginx

# skip installing Docker (never uninstalls it); or install it but leave
# DOCKER-USER unmanaged (not sticky — the next run without it puts it back)
DOCKER_ENABLE=0 /opt/agentoo/install.sh --only docker
DOCKER_FIREWALL=0 /opt/agentoo/install.sh --only docker

# who DOCKER-USER trusts, beyond the tailnet and the default private ranges
DOCKER_TRUSTED_SOURCES="100.64.0.0/10 10.0.0.0/8" /opt/agentoo/install.sh --only docker

# non-standard SSH port, if detection ever gets it wrong
SSH_PORT=2222 /opt/agentoo/install.sh --only ufw

# publish the site to the internet as well as the tailnet
UFW_PUBLIC_PORTS="80/tcp 443/tcp" /opt/agentoo/install.sh --only ufw

# swap: size it yourself, or opt out entirely
SWAP_SIZE_MB=4096 /opt/agentoo/install.sh --only swap
SWAP_ENABLE=0 /opt/agentoo/install.sh --only swap

# worker concurrency: derived from RAM by default; pin it and it sticks
WORKER_CONCURRENCY=6 /opt/agentoo/install.sh --only backend

# soft memory ceiling for the worker and everything its agents run
WORKER_MEMORY_HIGH=3G /opt/agentoo/install.sh --only backend

# restarts: wait for running turns (30 minutes by default), or don't wait at all
NODE_DRAIN_TIMEOUT=900 /opt/agentoo/install.sh
NODE_DRAIN=0 /opt/agentoo/install.sh

# which part of the system this box runs; only "both" installs in this release (see "Roles")
INSTALL_ROLE=node /opt/agentoo/install.sh --dry-run

# one-click updates (see "Updating"): where from, a token or an ssh key for a private repo, off.
# The same step makes the update check in the bell follow that repository: it adds
# UPDATE_CHECK_URL to .env for a GitHub repository, and never changes one that is there
UPDATE_BRANCH=main UPDATE_REPO_URL=https://github.com/you/agentoo3.git /opt/agentoo/install.sh --only update
UPDATE_GITHUB_TOKEN=github_pat_... /opt/agentoo/install.sh --only update
UPDATE_GIT_SSH_COMMAND='ssh -i /home/agentoo/.ssh/deploy_key' /opt/agentoo/install.sh --only update
UPDATE_ENABLE=0 /opt/agentoo/install.sh --only update

# your own domain over HTTPS (see "Your own domain (optional)" above)
HTTPS_DOMAIN=ai.example.com /opt/agentoo/install.sh --only https
HTTPS_EMAIL=you@example.com /opt/agentoo/install.sh --only https
CLOUDFLARE_API_TOKEN=... /opt/agentoo/install.sh --only https
```

Adding a package means appending to `PKGS_UTILS` in that file — nothing else.

## Adding a step

1. Write `scripts/NN-thing.sh`, sourcing `lib/common.sh` and `lib/config.sh`.
   If only a hub or only a node needs it, put `step_requires_role hub` (or
   `node`) on the line after the second `source`, before anything else, so that
   a standalone run on a box of the other role does nothing.
2. Add one line to the `STEPS` array in `install.sh`, in the form
   `"name:NN-thing.sh:roles:description"`. `roles` is a comma list of `hub` and
   `node`, the roles whose install runs the step (`hub,node` when both do); the
   description may contain colons. `./install.sh --list` shows the step, and
   `backend/tests/install-roles.test.ts` fails if the table and the
   `step_requires_role` calls disagree.

Numbers leave gaps on purpose: `70` backend setup (venv, `uv sync`) and its
systemd unit, once the backend exists.

## Notes

- **Credentials.** Postgres and Redis passwords are generated once and written
  to `.env` (mode 0600, owned by the invoking user, gitignored). Re-running a
  step reuses the existing value, so the app never breaks underneath itself.
  Roles are `CREATE`d or `ALTER`ed to match, so `.env` is always authoritative.
- **Restarts.** Re-running a step restarts a service only when it must: Redis
  only when its managed config block changed, a password was just generated or
  it was not running (a restart drops every connection the API, the worker and
  the job queue hold); the worker only after the node has drained; and during
  an update the Docker step leaves the backend services to the backend step,
  which restarts them once, later in the same run.
- **Reboots.** A `full-upgrade` can require one. The installer never reboots by
  itself; it reports it and `90-summary.sh` reminds you.
- **PEP 668.** Ubuntu 24.04+ marks the system Python as externally managed, so
  global `pip install` is refused. Use a venv, or `uv`, which the installer
  provides.
- **apt locks.** On a freshly booted VPS `cloud-init` and `unattended-upgrades`
  often hold the dpkg lock; the installer waits (up to `APT_LOCK_TIMEOUT`,
  default 300s) instead of failing.
- **Config prompts** are suppressed (`--force-confold`) and `needrestart` is put
  in automatic mode, so an upgrade never blocks on a full-screen dialog.
- **Streaming.** nginx has `proxy_buffering off` and a 300s read timeout on
  `/api/`, because token-by-token SSE responses break under default buffering
  and model generations outlive the default 60s timeout.
- **Tailscale SSH** (`TAILSCALE_SSH=1`) is off by default. It changes how the
  host authenticates SSH, which should be a deliberate choice.
- **Memory.** See below — this is the failure mode most likely to bite a small
  box, and it does not look like a memory problem when it happens.

## Running out of memory

An agent runs whatever the work needs: a test suite, a bundler, a type checker,
a dev server. Those spike, and a session's peak is nothing like its baseline.
Three things keep that from taking the machine — or the session — down with it.

**Swap.** The `swap` step gives the host a swapfile if it has none: twice RAM,
floored at 2GB and capped at 8GB, at `vm.swappiness=10` so pages only go out
under real pressure. It is a safety valve, not a tier of memory. Every failure
in that step is a warning rather than an error, because plenty of hosts (most
container runtimes) forbid `swapon` outright and an install must still finish
there.

**`OOMPolicy=continue` on the services.** This one is worth understanding,
because without it the symptom is unrecognisable. Everything an agent starts —
the `claude` process, its shells, its `bun test` runs — lives inside
`agentoo-worker.service`'s cgroup. systemd's `OOMPolicy` defaults to `stop`,
which means: *if the kernel OOM-kills anything anywhere in this unit's cgroup,
terminate the entire unit*. So one test run that exhausted the box took down the
worker, the agent it was driving, and the session with them.

What the operator saw was not "out of memory". It was

```
Turn failed: Claude Code process exited with code 143
```

— 143 being 128 + 15, SIGTERM, sent by systemd — four times in an hour, on four
sessions that had done nothing wrong. `continue` leaves the kill where it
belongs: one failed command, which the agent sees as a non-zero exit and can
work around.

**Sessions resume themselves.** A turn whose process was killed from outside is
not a failed turn: the conversation is intact, so the worker says so in the
transcript and picks the thread back up, up to three times before it stops and
explains why. A turn that failed for any other reason — including the CLI
crashing on its own, which would only crash again — still fails immediately
rather than being retried at model prices.

Check where a host stands with:

```bash
free -h                                          # swap present?
systemctl show agentoo-worker -p OOMPolicy       # want: continue
systemctl show agentoo-worker -p NRestarts       # climbing = something is killing it
grep oom_kill /sys/fs/cgroup/system.slice/memory.events
journalctl -u agentoo-worker | grep -i 'out of memory\|oom'
```

An existing install picks all of this up with

```bash
sudo /opt/agentoo/install.sh --only swap,backend
```

(`--only backend` alone is enough for the two knobs below — `swap` is only
needed if the swapfile itself should also be resized.)

`WORKER_CONCURRENCY` sets the *default* for how many session turns run at
once, machine-wide, across every project — the cap an admin sees on the
Settings page as "max concurrent sessions" until they save an override of
their own. The env var's own value is derived from RAM rather than pinned:
`clamp(floor(MemTotal / 4GB), 2, 8)`. A pinned `1` used to mean a second
project's session sat at "1 message waiting" until the first one's turn
finished, with nothing to say why; the floor is 2, not 1, because on a small
box two sessions competing for RAM degrade to throttling or a recoverable
SIGKILL the worker resumes from on its own, and either beats a session that
looks silently hung. Raise or lower the default explicitly with

```bash
WORKER_CONCURRENCY=6 sudo /opt/agentoo/install.sh --only backend
```

which is now sticky — remembered across a later plain re-run, the same way
`NGINX_DOMAIN` and `UFW_TAILSCALE_ONLY` already are, so tuning it once is not
undone by the next upgrade. An admin who instead saves a value on the
Settings page gets a cap that takes effect live, with no restart and no
install run at all — the worker polls it and re-applies it within seconds —
and that saved override stays in force across this installer running again:
re-running it (with or without `WORKER_CONCURRENCY` set) only ever changes
what the *default* falls back to, never a value an admin has explicitly
saved. Resetting the Settings-page value is what hands control back to this
env var. `WORKER_MEMORY_HIGH` defaults to `80%`: no arithmetic, scales with
whatever box this lands on, and leaves headroom for postgres, redis, nginx
and the frontend, none of which live in the worker's cgroup and all of which
have to survive an agent's test suite. It takes systemd's syntax (`3G`,
`80%`, `infinity` to disable it) and only ever throttles and reclaims, never
kills — so the agent slows down instead of the OOM killer choosing a victim
elsewhere on the machine, where losing postgres costs far more than a slow
test run.

If the box keeps hitting this on 4GB, the honest fix is still more RAM: Claude
Code alone asks for 4GB, so the floor of 2 concurrent sessions there is real
contention — just recoverable contention, not an invisible hang.
