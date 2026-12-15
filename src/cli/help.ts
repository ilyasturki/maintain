import { COMPARES } from '../core/prod-config.ts'
import { REVIEW_KINDS } from '../review/types.ts'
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
    status: `maintain status [<app>] [--json]

One line per app: mode, tier, open findings by severity, last scan.`,
    today: `maintain today [--json]

What to do today: at most five lines across every app, production before side
projects, real risks before development-only ones, fixes that are ready before
what needs you, one line per root cause. \`maintain\` alone does the same.`,
    findings: `maintain findings [<app>] [--app a] [--state s] [--watcher w]
                  [--severity s] [--top n] [--json]

List findings, most important first (same order as \`maintain today\`). Without
--state, every state that is still open.
  --state     one of: ${list(STATES)}
  --watcher   one of: ${list(WATCHERS)}
  --severity  one of: ${list(SEVERITIES)}
  --top       only the first n`,
    show: `maintain show <finding> [--json]

One finding with its events and attempts. A finding id can be shortened to
its first characters.`,
    dismiss: `maintain dismiss <finding> [--reason text] [--for 90d]

Ignore a finding, even while the detectors keep reporting it. With --for the
dismissal ends after that long (for example 90d) and the finding comes back.`,
    reopen: `maintain reopen <finding>

Bring back a dismissed finding, or one that was waiting on you.`,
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

One tick now: scan what is due, check production, fix what is allowed, run a
review when one is due, then notify.`,
    due: `maintain due [<app>] [--json]

What runs when: last run, next run and why, one line per app and watcher.`,
    daemon: `maintain daemon [--interval seconds]

Run a tick every minute (or every --interval seconds) until stopped. Only one
daemon runs at a time: a second one exits and names the process holding the lock.`,
    install: `maintain install --systemd [--dir d]

Write a user service unit that runs \`maintain daemon\`. It enables nothing:
the command to enable it is printed.`,
    init: `maintain init [<dir>...] [--depth n] [--yes]
              [--select all|active|tier|name,name]
              [--mode-prod m] [--mode-side m] [--mode app=m,app=m]
              [--ntfy url] [--webhook url] [--web-url url] [--systemd] [--dir d]

Guided first run: check the tools, find repositories, look at them (nothing
is changed), choose a mode, set up notifications and keep it running. Safe to
run twice. Nothing is chosen for you: without a terminal, or with --yes, no
mode is set unless a flag sets it, and Enter at a mode prompt leaves it unset.
  --select      all, active (default: everything not archived), a tier, or app names
  --mode-prod   one of: ${list(MODES)}, for the prod apps
  --mode-side   one of: ${list(MODES)}, for the side apps
  --mode        app=mode pairs, for example shop=propose,blog=report`,
    uninstall: `maintain uninstall [--data] [--yes] [--dir d]

Stop and remove the service unit. With --data, also delete the tool's own
state (database and cache). Your repositories are never touched.`,
    discover: `maintain discover <dir>... [--depth n] [--yes]

Find git repositories under these folders, list them with a guessed tier and
ask before adding them, with no mode chosen. --yes adds them without asking;
without a terminal and without --yes nothing is added.`,
    prod: `maintain prod add <app> [url] [--path /p]... [--expect text] [--yes]
             [--version-path p --version-key k [--compare package|sha]]
       maintain prod list | remove <app> | check <app>

Watch an app in production through its public urls only. add stores the urls,
paths and checks in config.toml; check runs the probes now.`,
    review: `maintain review <app> [--kind k] [--dry-run]

Run the monthly agent review of an app now. Kinds: security, health, ideas
(default all three). --dry-run prints what the agent would be given and runs
nothing.`,
    reviews: `maintain reviews [app] [--json]

Past reviews with their cost, time, and how many items were kept and dropped.`,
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
    prod: `maintain prod add <app> [<url>] [--path p]... [--expect text]
                         [--version-path p] [--version-key k] [--compare c] [--yes]
maintain prod list | remove <app> | check <app>

Watch an app that is live: the tool probes its address and compares the
running version with the repository. Without a url, add offers the homepage
from package.json and needs --yes to accept it.
  add     start watching (a plain http address is refused)
  list    every watched app
  remove  stop watching
  check   probe now, one line per probe
  --compare   one of: ${list(COMPARES)} (default package)`,
    review: `maintain review <app> [--kind k] [--dry-run]

Ask an agent to read the app and propose findings, once, now. --dry-run
prints what would be sent, from the registered path, and changes nothing:
no network, no clone, no cost.
  --kind   one of: ${list(REVIEW_KINDS)} (default: all three)`,
    reviews: `maintain reviews [<app>] [--json]

Past reviews, newest first, with what each kept, dropped and cost, and the
month's spend against the budget.`,
    version: `maintain version

Print the version.`,
}

export const SEVERITY_WORDS = list(SEVERITIES)
