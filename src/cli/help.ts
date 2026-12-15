import { MODES, SEVERITIES, STATES, TIERS, WATCHERS } from '../core/types.ts'

const list = (values: readonly string[]): string => values.join(', ')

export const COMMAND_HELP: Record<string, string> = {
    add: `maintain add <path>...

Register the git repositories at these paths. An app starts with no mode
chosen: the tool only scans and reports until you run \`maintain mode\`.
Its name is the folder name; two folders with the same name get the parent
folder as a prefix (labs-game, not game-2).`,
    apps: `maintain apps [--json]

List the registered apps with mode, tier and why the tier was guessed.`,
    remove: `maintain remove <app>

Unregister an app and drop its findings. The repository is never touched.`,
    scan: `maintain scan [<app>...] [--watcher w] [--verbose] [--json]

Run the detectors now. One summary line per app; --verbose lists every check.
  --watcher   one of: ${list(WATCHERS)}`,
    status: `maintain status [--json]

One line per app: mode, tier, open findings by severity, last scan.`,
    findings: `maintain findings [<app>] [--state s] [--watcher w] [--json]

List findings. Without --state, every state that is still open.
  --state     one of: ${list(STATES)}
  --watcher   one of: ${list(WATCHERS)}`,
    show: `maintain show <finding> [--json]

One finding with its events and attempts. A finding id can be shortened to
its first characters.`,
    dismiss: `maintain dismiss <finding> [--reason text]

Ignore a finding, even while the detectors keep reporting it.`,
    reopen: `maintain reopen <finding>

Reopen a dismissed finding.`,
    approve: `maintain approve <finding>

Approve a proposed fix and merge it.`,
    reject: `maintain reject <finding> [--reason text]

Close a proposed fix and remember why.`,
    undo: `maintain undo <finding> [--reason text]

Revert a merged fix and remember why.`,
    fix: `maintain fix [<finding> | --next | --pending] [--dry-run]

Fix one finding now, the next eligible one, or run the whole queue.
--dry-run only prints the plan. A fix you ask for by name ignores "no mode
chosen yet".`,
    attempts: `maintain attempts <finding>

Every fix attempt with its checks.`,
    pause: `maintain pause [<app>]

Stop the tool acting, on one app or on all of them.`,
    resume: `maintain resume [<app>]

Lift a pause.`,
    log: `maintain log [<app>] [--limit n]

The audit log, oldest first.`,
    serve: `maintain serve [--port n] [--host h]

The web app and JSON API. Default 127.0.0.1:4680. Off loopback it needs
MAINTAIN_TOKEN or a [web] token in config.toml.`,
    run: `maintain run

One tick now: scan what is due, fix what is allowed, notify.`,
    due: `maintain due

What runs when: last run, next run and why.`,
    daemon: `maintain daemon [--interval seconds]

Run a tick every minute (or every --interval seconds) until stopped. Only one
daemon runs at a time: a second one exits and names the process holding the lock.`,
    install: `maintain install --systemd [--dir d]

Write a user service unit that runs \`maintain daemon\`. It enables nothing:
the command to enable it is printed.`,
    init: `maintain init [<dir>...] [--depth n] [--yes]
              [--select all|active|tier|name,name] [--mode m] [--tier-mode tier=mode,...]
              [--ntfy url] [--webhook url] [--web-url url] [--systemd] [--dir d]

Guided first run: check the tools, find repositories, look at them (nothing
is changed), choose a mode, set up notifications and keep it running. Safe to
run twice. Every prompt has a default; --yes takes them all.
  --select      all, active (default: everything not archived), a tier, or app names
  --mode        one of: ${list(MODES)}, for every selected app
  --tier-mode   for example side=auto,prod=propose (tiers: ${list(TIERS)})`,
    uninstall: `maintain uninstall [--data] [--yes] [--dir d]

Stop and remove the service unit. With --data, also delete the tool's own
state (database and cache). Your repositories are never touched.`,
    discover: `maintain discover <dir>... [--depth n] [--yes]

Find git repositories under these folders and add them, with no mode chosen.`,
    tier: `maintain tier <app> <tier>

Set an app's tier. Tiers: ${list(TIERS)}.`,
    mode: `maintain mode [<app>... | --all | --tier t] <mode>

Choose what the tool may do. Modes: ${list(MODES)}.
  report    only tells you
  propose   prepares a branch and waits for your approval
  auto      merges alone only what a safe recipe changed and your checks passed
Stored by the tool, never in your repositories.`,
    watchers: `maintain watchers [<app>]

Every watcher and detector: state, interval, last run. Watchers: ${list(WATCHERS)}.`,
    digest: `maintain digest [--print]

Send the digest now, or only print it.`,
    doctor: `maintain doctor [--json]

Check the tools and the state the tool needs. Optional tools are marked
optional and never fail the check.`,
    version: `maintain version

Print the version.`,
}

export const SEVERITY_WORDS = list(SEVERITIES)
