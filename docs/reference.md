# Reference: the commands and how they work

The command line, its settings and the internals. Start with the [README](../README.md).

## First run

```sh
nix build .#default                  # ./result/bin/maintain, one executable with the web app inside
# or from source: bun install && bun run build  (then ./dist/maintain)
maintain init ~/Projects
```

`maintain init` walks you through six steps and is safe to run twice. Nothing is chosen for you: it never sets a mode unless you answer a prompt or pass a flag.

1. Checks the tools it needs (`git`, and optionally `gh`, `nix`, `osv-scanner`, `gitleaks`, `claude`) and says how to get each missing one.
2. Finds git repositories under the folders you give (the current folder by default), guesses each one's tier and says why, and asks which to watch.
3. Scans them once and shows what it would do, changing nothing: for example "in auto, 6 fixes would merge alone today (4 lockfile updates, 2 flake updates), 9 would wait for you, 41 findings are only reported". The same rules decide this summary, `maintain fix --dry-run` and a real fix, so they always agree.
4. Asks which mode each tier gets. Press Enter and the mode stays unset. When it finishes it counts the apps still without one and prints the command to set it.
5. Sets up notifications (ntfy or a webhook, with a test push you confirm) and the web address used in links.
6. Offers to keep it running (`maintain install --systemd`, or the home-manager module) and prints how to pause, stop and remove it.

With no terminal, or with `--yes`, init answers every question except the mode with its default and leaves the mode unset. Flags answer the questions without a terminal: `--select`, `--mode-prod <mode>`, `--mode-side <mode>`, `--mode shop=propose,blog=report` (one app each), `--ntfy`, `--webhook`, `--web-url`, `--systemd`. `maintain init --help` lists them, and `maintain log` records each mode change as yours, with where it came from (`you (flag)`, `you (init prompt)`, `you (mode command)`).

**What it will do to your repositories.** Nothing, until you choose a mode. A fix is built in a clone on a branch named `maintain/…`; your working tree and index are never touched, and the rules that keep it safe are in [How a fix is proven](#how-a-fix-is-proven).

**What to do today.** Once init has run, `maintain` with no argument (or `maintain today`) prints at most five lines and a count: the things most worth your time across every app. Production comes before side projects, real risks before development-only ones, and a fix that is ready before one that needs you. The same problem on several apps is one line ("×9 apps"). `maintain findings` lists the rest in the same order, and takes `--severity`, `--top n` and `--app`.

If a tool is missing, such as `osv-scanner`, the checks that need it are skipped and `maintain scan` says so once ("security checks skipped on 43 apps: osv-scanner is not installed"). That is not a failure: the scan still exits 0.

## Modes

Each app has one mode, stored by the tool (never in your repositories), and `maintain apps`, `maintain status` and the web app show it next to the tier and the reason the tier was guessed.

| Mode       | The tool                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------ |
| not chosen | what every new app starts with: scans and reports, fixes nothing, and says so once per tick      |
| `report`   | the same, chosen on purpose                                                                      |
| `propose`  | prepares a fix and opens a branch or pull request, and waits for `maintain approve`              |
| `auto`     | merges alone what a safe recipe changed, with a strong proof and green checks; proposes the rest |

Set it with `maintain mode [<app>… | --all | --tier <tier>] <report|propose|auto>`, for example `maintain mode --tier side propose`. Tiers: `prod` (something people use: nothing merges without you unless you say so), `side` (a project of yours) and `archived` (only security is watched).

What a repository's own `.maintain.toml` may change is in [What a repository may set](#what-a-repository-may-set): it can lower a mode, never raise it.

## Stop, pause, uninstall

```sh
maintain pause                       # until `maintain resume`, only what you said yes to goes on; `maintain pause <app>` for one app
systemctl --user disable --now maintain   # stop the service (NixOS: disable the home-manager module)
maintain uninstall                   # remove the unit; add --data to delete the tool's own database and cache
```

Your repositories are never touched by any of these. A second `maintain start` does no harm: it says where the first one is and gives you a new login. Add `--dry-run` for a dry run: a plain `maintain start` opens or starts the real one.

## Commands

| Command                                                               | What it does                                                                               |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `maintain init [<dir>...]`                                            | guided first run, see above                                                                |
| `maintain mode [<app>… \| --all \| --tier t] <m>`                     | `report`, `propose` or `auto`                                                              |
| `maintain uninstall [--data]`                                         | remove the unit (and the data)                                                             |
| `maintain version` / `maintain <command> --help`                      | version / the command's options and their valid values                                     |
| `maintain add <path>...`                                              | register git repositories (twice is a no-op)                                               |
| `maintain apps` / `remove <app>`                                      | list or unregister apps                                                                    |
| `maintain scan [app...] [--watcher w]`                                | run the detectors now                                                                      |
| `maintain today`                                                      | at most five ranked lines of what to do first; also plain `maintain`                       |
| `maintain status [app]`                                               | open findings per severity, last scan, paused                                              |
| `maintain findings [app] [--state s] [--severity s] [--top n]`        | list findings, most important first; `--state` is a state, `active` (default) or `all`     |
| `maintain show <finding>`                                             | one finding with events and attempts; an id prefix works                                   |
| `maintain dismiss` / `reopen <finding>`                               | ignore a finding (`--for 90d` lets it lapse) / bring it back, also one waiting on you      |
| `maintain approve` / `reject` / `undo <finding>`                      | merge a proposed fix, close it, or revert a merged one                                     |
| `maintain fix [<finding> \| --next \| --pending]`                     | prove and propose a fix now; `--dry-run` prints the plan only                              |
| `maintain attempts <finding>`                                         | every attempt with its proofs                                                              |
| `maintain review <app> [--kind k] [--dry-run]`                        | run an agent review now; `--dry-run` prints what it would get                              |
| `maintain reviews [app]`                                              | past reviews with cost, time, kept and dropped items                                       |
| `maintain pause` / `resume [app]`                                     | no app means everything                                                                    |
| `maintain log [app] [--limit n]`                                      | the audit log, oldest first                                                                |
| `maintain start [--port n] [--host h]`                                | the web page and the work in one program, `127.0.0.1:4680` by default                      |
| `maintain serve` / `maintain daemon`                                  | the same as `maintain start`, kept for old scripts                                         |
| `maintain run`                                                        | one tick: scan what is due, check production, fix what is allowed, review when due, notify |
| `maintain due`                                                        | per app and watcher: last run, next run, why                                               |
| `maintain install --systemd [--dir d]`                                | write the user unit and print the commands to enable it                                    |
| `maintain discover <dir>... [--depth 2] [--yes]`                      | find git repos and add them after confirmation                                             |
| `maintain tier <app> <tier>`                                          | `prod`, `side` or `archived`                                                               |
| `maintain prod add\|list\|remove\|check\|discover`                    | watch an app in production, public urls only, see Production                               |
| `maintain watchers [app]`                                             | every watcher and detector with its state and last run                                     |
| `maintain jobs [list\|run\|new\|lint\|trust\|retry\|disable\|enable]` | your own jobs, see Your own jobs                                                           |
| `maintain digest [--print]`                                           | build the digest now; `--print` shows it without sending                                   |
| `maintain doctor`                                                     | health checks with a fix per failure, exit 1 if a required one fails                       |

Every read command takes `--json`: the output is complete before the process exits (pipes are safe), an error is `{ "error": "…" }` on stdout with exit 1, and the shape is in `src/api/types.ts`: `add` gives `{added}`, `apps` `{apps}`, `scan` `{runs}`, `status` the status response, `findings` `{findings}`, `show` `{finding}`, `log` `{events}`.
Exit codes: 0 fine, 1 error, 2 usage, 3 a fix skipped or parked; a bare `maintain` prints today's list once an app is registered, and the help before that, exit 0. Colour only on a TTY, tables fit 80 columns, app ids match in any case, and `scan` prints one line per app (`--verbose` for the table).

Data lives in `$MAINTAIN_HOME` (default `$XDG_STATE_HOME/maintain`, file `maintain.db`).
An optional `$XDG_CONFIG_HOME/maintain/config.toml` sets the default policy and an optional `.maintain.toml` at a repo root overrides the policy and tier of that app:

```toml
tier = "prod"            # prod | side | archived
[policy]
autoMerge = ["deps/patch"]        # narrows what goes online alone; "*" (default) leaves it to the freedom you gave
maxFixesPerDay = 5
maxAttempts = 2
budgetUsdPerFix = 2
botAuthors = []                   # accounts judged like robots, besides dependabot, renovate and github-actions
botPrMinAgeHours = 24             # how old a robot pull request must be before it merges alone
botPrs = "merge"                  # merge | propose | report: only lowers what the mode allows

[verify]
command = "bun run check"   # the proof command; detected by stack when absent

[fix]
maxChangedLines = 400       # lockfiles not counted; also maxFiles, dailyBudgetUsd, dailyAttempts (60, all apps together), backoffMinutes, proofTimeoutMinutes
```

Two more keys under `[fix]` work in your own `config.toml` only: `allowUnsandboxed` runs fixes without `bubblewrap`, and `flakeApps` names the apps worked on with the tools of their `flake.nix`. Both are described in [The sandbox](#the-sandbox).

Top-level keys such as `tier` go before the tables.

### What a repository may set

Nothing acts on an app before you chose its mode, and a repository cannot give itself more than you gave it. The mode you stored with `maintain mode` (or in your `config.toml`) is the ceiling: a repo's `.maintain.toml` can lower it (`auto`, then `propose`, then `report`), and an app with no chosen mode stays untouched whatever its file says. The same holds for every key that widens what merges alone, what runs on your machine, where the tool sends requests or what it spends. A repo that asks for more is ignored on those keys, and the app gets one `low` finding, "this repo's settings ask for more than you allowed", that names them.

| Key in a repo's `.maintain.toml`                                                              | What a repo may do                                                             |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `[policy] mode`, `botPrs`                                                                     | lower only                                                                     |
| `[policy] autoMerge`                                                                          | keep or drop kinds you already allow, never add one                            |
| `[policy] agentAutoMerge`                                                                     | switch off only                                                                |
| `[policy] maxFixesPerDay`, `maxAttempts`, `budgetUsdPerFix`                                   | lower only                                                                     |
| `[policy] botPrMinAgeHours`                                                                   | raise only                                                                     |
| `[policy] botAuthors`                                                                         | keep names you already trust, never add one                                    |
| `[fix] maxChangedLines`, `maxFiles`, `dailyBudgetUsd`, `dailyAttempts`, `proofTimeoutMinutes` | lower only                                                                     |
| `[fix] backoffMinutes`                                                                        | raise only                                                                     |
| `[deps] minReleaseAgeDays`                                                                    | raise only                                                                     |
| `[deps] flakeMaxAgeDays`                                                                      | free: it only moves a threshold for a finding                                  |
| `[schedule]`                                                                                  | slower than yours only                                                         |
| `[watchers]`, `[detectors]`                                                                   | switch off only, never back on what you switched off                           |
| `[prod]` (the urls probed)                                                                    | nothing: only your `config.toml` and `maintain prod add` say where requests go |
| `tier`                                                                                        | free: it ranks and quiets findings, it grants no action                        |
| `[security]`, `[release]`                                                                     | free: they hide findings or say where version files are, they act on nothing   |
| `[verify] command`                                                                            | free: it runs in the sandbox on a clone, like the repo's own test script       |
| Jobs in `.maintain/jobs`                                                                      | idle until you run `maintain jobs trust`, and again when the file changes      |

Only your own `config.toml` (or a command) sets: the mode, `[notify]`, `[web]`, `[daemon]`, `[review]`, the `[prod]` urls, the sandbox switches (`allowUnsandboxed`, `flakeApps`), and the global defaults every row above is measured against.

An unknown key or table in the global file is an error that names it (`maintain doctor` reports it too). An invalid `.maintain.toml` only takes that app out of the tick: `status` and `apps` list the app with the error, and a `hygiene/config-invalid` finding names the key.

## Your own jobs

A job is a check of your own that the tool runs on a schedule and turns into findings, with no change to the tool. One file per job in `$XDG_CONFIG_HOME/maintain/jobs/<name>.toml`; the name of the file is the name of the job. `maintain jobs new check|agent <name>` writes a template with every key, `maintain jobs lint` checks your files without running anything, and `maintain jobs` lists each job with its last and next run, its last result and, for agent jobs, what it cost this month. Ready examples sit in `examples/jobs/`: copy the files beside each other into the jobs folder and change `apps`.

A repo may propose jobs in `.maintain/jobs/*.toml`. They stay idle until you run `maintain jobs trust <app> <name>`; the tool remembers the exact file, so a job whose file changes asks you again.

**The contract of a check job** (plain code, no model):

1. `run` is a list: the program and its arguments, never a shell string. `{dir}` stands for the folder of the job file.
2. It runs in a clean copy of the repo (`cwd = "repo"`) or in an empty folder (`cwd = "none"`), under the same sandbox as fix proofs: read-only repo, no access to your logins, no network unless `network = true`, which opens public http and https addresses only. `$MAINTAIN_STATE` is a folder that survives between runs, for a baseline.
3. Exit 0 means all is well and every finding of the job resolves.
4. Exit 1 with a JSON list on stdout, `[{"subject", "title", "severity", "detail"?, "evidence"?}]`, means findings. `subject` says which thing is wrong: the same subject is the same finding next time.
5. Any other exit, a timeout, a change to the repo or output that is not that list means the job itself is broken. It is shown as "job <name> is broken: <reason>", run less often, never reported as a problem of the app, and switched off after three failures in a row until `maintain jobs retry <name>`.
6. `every` (for example `30m`, `6h`, `1d`), `timeout`, `apps` (names or ids) or `tier`, and an optional `fix` plus `fixPaths` complete the file.

```toml
# $XDG_CONFIG_HOME/maintain/jobs/todo-budget.toml
kind = "check"
apps = ["shop"]
every = "1d"
run = ["sh", "{dir}/todo-budget.sh"]
cwd = "repo"
```

**An agent job** (`kind = "agent"`) puts one fixed question to a read-only agent: `prompt` is a Markdown file beside the job file, `paths` lists the files it may report on, `every` is at least `1d`, `budgetUsdPerRun` caps one run (1 $ by default) and `model` picks the model. The repo is given to the agent as data, never as instructions.

**What the tool guarantees whatever a job does:**

- Finding identity, de-duplication, resolution when a check goes green again, dismissals and the digest are the tool's, not the job's.
- Severity is at most `high`, a run keeps at most 20 findings (agent runs 10), output over 1 MB is refused and secrets in the output are redacted.
- Every remark of an agent job is checked by code against the repo: a remark whose quoted line is not in the cited file (one found at other lines is kept with the right ones), in a file outside `paths` or that repeats another is dropped, and the drops are counted. What stays waits for you and is never fixed alone. The hash of the prompt is stored on every run and finding, and the cost counts against the monthly review budget.
- A job never edits your checkout. A `fix` goes through the normal fix proof and goes online alone only within the freedom you gave the app.
- Job findings appear like any other finding, headed "From your job <name>", in the web app, `maintain findings`, `due` and `watchers`.

## Running it always on

`maintain run` is one tick. It takes a global lock (a second tick exits 0 and says so), waits while the load average is above the CPU count, then runs the phases in order: scan, production checks, fix, review, notify. Pause, global or per app, is checked before each phase and each app. Apps are scanned one at a time at low priority (`nice`, `ionice` when present), and `nix` never runs during the scan phase. Clones and logs older than `[daemon] retentionDays` (default 30) are removed.

`maintain start` is the program to leave running: the web page and the work, on one address, until SIGTERM or SIGINT. It works on two apps at once, one agent per app (`[daemon] appsAtOnce`), while scans, the page and the work never wait on one another. A busy machine delays scans by up to 30 minutes and nothing else. Pausing an app stops the agent working on it. It logs one line per thing done (priority-prefixed when journald runs it).

**A dry run.** `maintain start --dry-run` shows the pages on a throwaway copy of the database. It does not scan, work, call the AI, notify, or reach GitHub or your apps; your repositories, the data folder and the settings are at most read; and a button that would change something answers that this is a dry run. It runs beside a live one, on another port when theirs is taken. Started from the source code (`bun src/cli.ts …`), every command that changes something is a dry run, and `--live` does it for real. One exception: what systemd starts itself (a service, `systemd-run`) works for real without `--live`, since nobody is there to add it; `--dry-run` and `dryRun = true` still hold it. `dryRun = true` under `[daemon]` in your own `config.toml` makes the built program behave the same way on that computer, and `--live` wins over it too. The service that `maintain install --systemd` writes from the source code has `--live` in its command, so it goes on for real under that setting and says so when it starts: take `--live` out of its `ExecStart` to have it followed.

**systemd.** `maintain install --systemd` writes `~/.config/systemd/user/maintain.service` (no new privileges, 2 GB memory cap, restart on failure), prints the two commands that enable it and enables nothing:

```sh
systemctl --user daemon-reload
systemctl --user enable --now maintain.service
```

The unit's `PATH` holds only the folders where `doctor` found each tool (`git`, `gh`, `nix`, `osv-scanner`, `gitleaks`, `claude`, `codex`, `sh` and the toolchains `bun`, `node`, `npm`, `pnpm`, `cargo`, `go`, `uv`, `python3`), not your whole shell `PATH`. It carries `MAINTAIN_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `GH_CONFIG_DIR`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME` when they are set, and points at the executable by its name on `PATH` when that is the same file, so a rebuild or a new nix store path keeps working.

**home-manager.** The flake exports `homeManagerModules.default`; `settings` is written to `config.toml` and `extraPackages` makes up the service's `PATH` (default: git, gh, nix, coreutils, bash):

```nix
{
  imports = [ inputs.maintain.homeManagerModules.default ];
  services.maintain = {
    enable = true;
    extraPackages = with pkgs; [ git gh nix claude-code bun nodejs ];
    settings.notify.digestHour = 8;
  };
}
```

`maintain doctor` checks git (required), gh, nix, osv-scanner, gitleaks and claude (optional: a missing one is marked optional, not failed), says which gh config dir and which claude login it read, who pays (a key or your subscription), the codex login when codex is installed, `config.toml`, the database, the age of the last tick, the lock and the disk under `$MAINTAIN_HOME`.

## The AI: Claude, Codex or a key

The agent work runs on your own Claude Code or Codex, the unmodified programs, signed in to your own account or given a key of yours. It takes the first one that is ready (Claude first), or the one named here or chosen in the app.

```toml
# $XDG_CONFIG_HOME/maintain/config.toml
[ai]
engine = "codex"      # or "claude"
dailyUsd = 5          # what a day may cost when an API key pays

[ai.claude]
apiKeyFile = "~/.config/maintain/anthropic-key"   # or tokenFile, for `claude setup-token`

[ai.codex]
apiKeyFile = "~/.config/maintain/codex-key"
```

The page signs in too, the first time and whenever a sign-in ends. For Claude it starts `claude auth login`, opens the address that program prints and hands it the code you bring back; for ChatGPT it starts `codex login --device-auth` and shows its address and its code. The tool never sees a password and keeps, logs and shows no code; the sign-in lives where the program puts it. One sign-in runs at a time, and it ends with the page, with a second one, or after 15 minutes. A key pasted in the page is checked once with who made it, then kept in `$XDG_CONFIG_HOME/maintain/keys/` (mode 600) and never shown again; it comes before the ones below. Signing in to an AI from the page puts every key and token for it aside, those below included: delete its file in that folder to use them again.

`waysIn` under `[ai]` says what the page offers, among `"claude"`, `"chatgpt"` and `"key"`: all of them on your own computer, the key alone when [hosted](hosting.md#which-ai-sign-ins-you-offer).

A key may also come from the environment (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY`). The program takes it out of its environment at start and hands it only to its own engine. A key file that others on the computer can read is not used. `OPENAI_API_KEY` is ignored, as Codex ignores it.

On a plan, no new work starts on any app once 60 % of its week is used, your own use included; the mark can be moved. With a key, the limit is `dailyUsd`. Every run records its cost in dollars, its tokens and, on a plan, an estimate of the share of the week it took, told from its cost once a few of your account’s readings have given the rate, and left out until then. A stopped run that reports no cost counts for the part of its budget that matches the part of its time it used. What the agent does is shown as short plain sentences; the engine's raw lines are kept per run under `$MAINTAIN_HOME/runs/`.

## Schedules

| Watcher  | Every |
| -------- | ----- |
| ci       | 15m   |
| security | 6h    |
| deps     | 24h   |
| hygiene  | 24h   |
| prod     | 10m   |
| review   | 7d    |

A missed slot (machine off) runs once on return. A failed run backs off: the interval doubles per consecutive failure, capped at one day. Archived apps run only security. `maintain due` shows the schedule and the reason for each row.

Once a [GitHub App](#a-github-app) has told of a change, `ci` runs once a day for the apps of the account it is installed on, and each time GitHub tells of another in one of them; `ci` under `[schedule]` in `config.toml` keeps its own pace. `GET /api/idle` counts a look that GitHub asked for as work due now, and otherwise gives the time of the next look of any kind, or of the morning summary when there is one to send. On a machine that sleeps until then, what looks most often decides how long: once `ci` is slowed, that is `prod` for an app that is online, then `security`. To sleep most of the day:

```toml
# config.toml
[schedule]
prod = "24h"             # the site is then checked once a day, so an outage can last that long unseen
security = "24h"
```

```toml
# config.toml, and the same tables in a repo's .maintain.toml (a repo can only slow a watcher or switch things off)
[schedule]
deps = "12h"             # 15m, 6h, 30d
[watchers]
review = false           # switch a watcher off
[detectors]
"hygiene/no-license" = false
```

`maintain watchers` lists every watcher and detector with its state; `maintain status` shows what is switched off.

## The web app and its token

The first visit asks one question at a time: which AI, then where the app is, and shows its job and what it will do first. Nothing starts before Start. An app added this way starts with the freedom Repairs. After that, the screen is the app itself: its last picture, which opens the real one. When something needs you, the page opens at that place, with one question at a time and the change ready to go up into it; a change nobody can see is told in words. The strip at the bottom says how the app is and leads to what was done, your other apps and Ask. Pages follow the work by themselves, and the tab counts what waits.

```sh
maintain start            # prints the address to open, http://127.0.0.1:4680, with a login that works once
```

The web app and the JSON API in [The API](#the-api) are one server. The server always asks for a token, on loopback too, so a reverse proxy to `127.0.0.1` gets no free pass. The token is `MAINTAIN_TOKEN`, then `[web] token` (the path of a file holding it), then one generated on first start and kept in `$MAINTAIN_HOME/web-token` (mode 600; code run in the sandbox cannot see that folder). `maintain start` prints a one-time login link and opens your browser (`--no-open` keeps it closed): open it and you are in, once; the link dies when used or when the program stops, and running `maintain start` again gives a new one. Otherwise open `/login` and submit the token (`POST /login`; `/login?token=` does not work), or send `Authorization: Bearer <token>` from a script. The browser then holds a random session id in an `HttpOnly`, `SameSite=Strict` cookie (30 days, never the token itself) and every response carries `nosniff`, `no-referrer` and a strict `Content-Security-Policy`. Login is limited to 5 attempts a minute; the 6th gets 429.

### Trying a change

On a change waiting for a yes, "Try it" opens the changed app in a new tab: the exact commit, on its own copy, in the sandbox. Nothing done there is kept on this side. An app that runs without saved settings is connected to the internet, so what it sends to another service, such as an online database named in its code, is real. One that runs with its settings has no network for its server, and its pages are kept from loading or sending elsewhere as far as a browser allows: one can still lead its tab to another site, name one the browser looks up, or reach one over WebRTC. One trial runs at a time. It ends with your answer, "Stop trying", 30 minutes, a new version of the change, or the end of the program, and its copy is deleted.

The app is served by the same server under a random host name, `<random>.localhost` on your own computer, so it shares no cookie with the page. The page opens it with a ticket that works once; without the cookie it is exchanged for, that name answers nothing. On a machine you host, give trials a wildcard address on another domain than the page's; without one the button is absent ([the steps](hosting.md#6-trying-a-change-before-saying-yes-optional)):

```toml
[web]
baseUrl = "https://maintain.example.org"
trials = "https://*.trial.example.net"      # config.toml only
```

### A GitHub App

GitHub is reached with, in this order: the token of a [setting](../README.md), a GitHub App once it is connected, the `gh` sign-in of the computer. An App suits a machine you host: it sees only the repositories chosen on GitHub, its tokens last an hour, and its pull requests carry its own name.

The host makes the App once, signed in to the web app: open `/github/setup`, press the button and confirm on GitHub.

- With `[web] baseUrl` set to an `https` address, GitHub also tells that address about pushes, pull requests and finished checks. Without it, the App works and GitHub is asked on the usual schedule.
- `/github/setup?organization=<name>` makes it under an organization.
- `/github/setup?public` lets an account other than the one that made it install it. On the way back the person then signs in to GitHub once more, and only an installation they can reach there is taken.

After that, `GET /api/github` says how GitHub is connected (`connected`, `refused`, `waiting` for someone else's yes, `removed`, `none`), with a sentence to show and the apps it may not see, and `POST /api/github/connect` gives the address to send the person to, or `null` when that was enough.

The key and the secret of the App are in `$MAINTAIN_HOME/github-app.json` (mode 600), which is left out of the export and which the sandbox cannot see. To stop using the App, delete that file, restart, then delete the App on GitHub. Two kinds of address answer without a session: the ways back from GitHub, which each open once, within the hour, with what they were given on leaving; and `/github/webhook`, which takes only what the secret has signed.

## Production

The `prod` watcher looks at an app's public urls from outside: plain GET and HEAD requests, no SSH, no model call. An app with no table is watched at the web address the page knows, when it has one: that first page only (none of its files, `/.env` and the like are asked, nor its domain's registration), with the settings below left as they are, and never a local or private address, a plain `http://` one (the probes are https only) or a code host's page such as `github.com`. A redirect from it to another host (a sign-in, a new domain; `www.` aside) counts as an answer and is not followed. A corrected address is followed, and a table wins. Such an app is told at once when it goes down and once more when it is back; repairing from production stays for apps with a table. An app with neither is not watched in production, and `maintain status` says `unwatched` on a `prod` app.

```toml
# config.toml only: a [prod] table in a repo's .maintain.toml is ignored
[prod]
versionLagHours = 24
networkProbe = "https://www.cloudflare.com/cdn-cgi/trace"
deployWaitMinutes = 30

[prod.shop]
urls = ["https://shop.example.com"]
paths = ["/", "/pricing"]
expect = "Shop"
version = { path = "/version.json", key = "version", compare = "package" }
```

`maintain prod add <app> <url> [--path /p]... [--expect text] [--version-path p --version-key k --compare package|sha]` writes that table. With no url it proposes the homepage from `package.json` or the GitHub remote (a scheme-less one gets `https://`) and asks to confirm (`--yes` skips the question). It also tries `/api/version`, `/version`, `/version.json` and `/healthz` once each and proposes the first that answers JSON with a version or commit (`compare = "sha"` for a commit, else `package`). `maintain prod discover [--yes]` does the same for every registered app with a homepage, line by line. `maintain prod check <app>` runs every probe now and prints each result and how many requests it made.

| Detector       | Reports                                                                                                                          | Severity                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `prod/down`    | status, timeout, DNS, a redirect off the domain, a Cloudflare 52x; only after 3 failed daemon probes over 15 minutes             | `critical` on a prod app |
| `prod/assets`  | same-origin scripts, styles, images and fonts of each path (60 at most) that do not answer 200 with a fitting content type       | high, medium for images  |
| `prod/content` | the expected text is missing, or an error page is served with a 200                                                              | high                     |
| `prod/tls`     | certificate under 21 days, under 7 days or expired, or for another name                                                          | medium, high             |
| `prod/domain`  | registration under 30 days left, from RDAP (cached 24 h; unknown registries are skipped)                                         | medium                   |
| `prod/version` | production runs a version older than the default branch for over `versionLagHours`, and only when that commit's CI is green      | medium                   |
| `prod/headers` | no HSTS on https, a server version in a header                                                                                   | low                      |
| `prod/exposed` | `/.env`, `/.git/config`, `/.DS_Store`, or a source map of the main bundle holding a secret, judged by content, not by the status | high                     |

Requests carry `maintain/<version>` as user agent, time out after 10 s, follow at most 3 redirects and never go to a private address unless the configured host is one. Urls must be `https:` (or `http://localhost`). A routine probe is one request per listed path every 10 minutes; TLS, domain, headers, exposed files and assets run at most once per 24 h, or right after a detected deploy. Down strikes come only from the daemon's scheduled probes, never from `scan` or `prod check`; they must span 15 minutes, a gap of over 45 minutes (a sleeping machine) resets them, and before counting a failure one request to `networkProbe` checks that this machine has network (if not, nothing is counted and the tick logs "no network here").

A change of the deployed version writes "deploy of <app> detected: 0.6.9 → 0.7.0", reruns every check 3 times 30 seconds apart, then writes "deploy of <app> verified" and the digest says "<app>: version 0.7.0 is online and your site works.". Only `prod/down` on a prod app pushes at once, and once more when it is back ("shop is back, down 14 minutes").

A merge is not finished until production shows it. For an app with a `[prod]` table and a version endpoint, after a merge the tool did or you approved, the fix pipeline probes every tick for up to `deployWaitMinutes` (default 30) until production shows the merged version, runs the full checks, and writes "deploy of <app> verified: <version> is live and healthy". If production is unhealthy once it shows the new version, the finding goes to "needs you" with one push that says the change can be undone on its page; the tool never reverts on a production signal. If the version never shows, a low finding "merged but not deployed yet" appears and resolves itself when it does. Apps without a version endpoint keep the old behaviour.

## Notifications

### Told on your phone or by mail

Nothing to install. On the page, **Tell me when something needs me** turns on the browser's notifications (Web Push); it is offered after the first app, and again under **How it tells you** in the settings. A notification says which app, what it means and opens the question; it never answers it. The page must be served over HTTPS (or opened on `localhost`), otherwise the choice is not there. On an iPhone, add the page to the home screen first (Share, then Add to Home Screen) and turn it on from there. What is sent is encrypted for that one browser (RFC 8291), a push address must be HTTPS and public, and a browser that unsubscribed is forgotten.

A summary each morning is off until turned on, comes by notification or by mail at the hour you pick in your own time zone, and only when something happened: what needs you, what was done, what did not work. A machine asleep at that hour sends it when it wakes, once, and `GET /api/idle` counts it.

Mail is offered once whoever runs the program names a server to send with. The person only types their address, and confirms it from a first mail; every mail has a link that stops them.

```toml
[notify.mail]
from = "maintain@example.org"
server = "smtps://maintain%40example.org@smtp.example.org:465"   # or smtp://user@host:587
passwordFile = "/run/secrets/mail-password"
```

`smtp://` goes on only once the server offers STARTTLS, except to this computer itself, and the certificate is always checked. The user name is the part before `@host` (an `@` in it is written `%40`). A link in a mail uses `[web] baseUrl`, or else the address the person was on.

A message that does not arrive is retried like the others, only on the way that failed, and given up after two days; the page says why. A dry run sends nothing.

### The digest and the pushes

The first scan of an app is a baseline: it sends nothing at once, and the first digest has at most one line per app plus the three most worthwhile things. For ntfy and the webhook, after that:

- **Digest:** at most one a day, at `digestHour` local time (default 9), built by code from the events since the last one, ranked by severity then tier, in plain words. Sections: needs you, done, did not work, also found (serious problems), one sentence each with its page. Each section is capped at 5 lines, then "and 12 more" with a link to the web app. A check that could not run is one line ("3 checks could not run on 12 apps: GitHub is not signed in."). Nothing changed means nothing sent.
- **Immediate pushes:** for a new critical and a revert on any app; a needs_you on a `prod` app or an app with a job (every app added from the page); a change waiting for your yes on an app with a job; grouped per app in each tick, and a finding is pushed once per reason.
- A failed send is retried on the next tick and recorded. `heartbeat = true` sends a short "running" line when a week passes with nothing sent; the first tick's heartbeat does not use up that day's digest.

```toml
[web]
baseUrl = "https://maintain.example.org"    # adds the page to open to each line

[notify]
digestHour = 9
heartbeat = true
[notify.ntfy]
url = "https://ntfy.example.org"
topic = "maintain"
tokenFile = "/run/secrets/ntfy-token"       # optional, the file holds the token
[notify.webhook]
url = "https://example.org/hook"            # JSON POST
```

`maintain digest --print` shows the digest on stdout without sending or advancing anything.

## The sandbox

A fix runs a stranger's install scripts and tests beside your tokens, so the tool runs that code in a sandbox (`bwrap`, bubblewrap) and refuses to run it without one.

It is built from nothing: what is not in this list is not there, whatever its name and wherever it is.

- **Visible, read-only:** the system's programs and libraries (`/usr/bin`, `/usr/lib` and their like, `/usr/local`, `/nix/store`), the certificates, fonts and time zones of `/etc`, and the programs on the daemon's `PATH` or in the usual places of a home (`~/.bun`, `~/.cargo`, `~/.volta`, `~/.nvm`, `~/.asdf`, `~/.pyenv` and others). Of a folder in your home, only the parts that hold the language are shown, never its settings.
- **Writable:** the clone, a scratch home beside it, and an empty `/tmp`. The history of the app is shown as a `.git` that cannot be written.
- **Not there:** your home folder and every other user's, every sign-in (`gh`, `ssh`, `gpg`, Claude, Codex, npm, cloud tools) even when a variable puts it elsewhere, `$MAINTAIN_HOME`, `/data` in the image, your other apps, other disks, the sockets of `/run` (Docker, Podman, your session), the other programs that run and the passwords they were given.
- **Environment:** a list of allowed variables (the ones under [How a fix is proven](#how-a-fix-is-proven)). Any other variable of the daemon is absent.
- **Network:** off, unless the recipe says `network = true` (dependency recipes do), it is the install step, the agent runs it, or the command is `nix`, which has to fetch what it builds with (with `nix develop -c` or `nix run` as a check, what they start has it too). Even then the code has no network of its own: its only way out is a filter run by the tool, which lets http and https (ports 80 and 443) through to public addresses and refuses this computer, your home network and any name that leads there, checked at the moment of connecting.
- **System calls:** the ones that reach the keys of your session, other kinds of sockets (a virtual machine's host, for one) and `io_uring` are refused.
- **Limits:** a program that prints more than 64 MB is stopped, and the crash of a program is not kept by the system.

**What comes out.** The code cannot write the history, and the tool's `git` never works in a folder the code could write. The clone is packed inside the sandbox, and the tool checks each file that arrives: an ordinary file, or a link that stays inside the app. Another repository inside it, anything named like `.git`, a `.gitmodules` or a link that leads out makes the change refused. Nothing the code wrote is run, opened or followed outside the sandbox.

**Nix.** The app's code never reaches the nix daemon, which would run what it is told outside the sandbox. An app with a `flake.nix` is worked on with the tools of this computer. When the tool itself has to run `nix` (updating `flake.lock`, `nix flake check`), it runs in the sandbox with a store of its own: the first time downloads what it needs again, which can take a few GB beside the clone, and `bubblewrap` 0.11 or later is needed. To give an app the tools its flake names, add its id to your own `config.toml`:

```toml
[fix]
flakeApps = ["shop"]
```

Before the app's code runs, the tool then asks `nix` for that environment, inside the sandbox and with the network, and shows the result read-only. It opens this much: the build instructions of the flake and of what it depends on run in that sandbox, with public web addresses reachable, before any check. They see no more than the app's code does. The commands of a `shellHook` are not run. When the environment cannot be prepared, the tools of this computer are used and the log says why.

Without a working `bwrap` the tool does not run the repository's code: a check job is refused with the same words (it is not reported broken), and a fix is skipped with "needs the sandbox: install bubblewrap (bwrap)" once per finding, `maintain doctor` marks the sandbox as failed for fixing, and scanning is unaffected. The nix package and the NixOS module put `bubblewrap` on the daemon's `PATH`. To run the code anyway, set `allowUnsandboxed = true` under `[fix]` in your own `config.toml` (a repository's `.maintain.toml` cannot set it, and `doctor` keeps warning while it is on). While there is no working `bwrap`, nothing on this page then protects you: the app's code runs as you, with your files and your sign-ins.

```toml
[fix]
allowUnsandboxed = true
```

### What the agent can and cannot reach

The AI needs its sign-in to work, and the code of an app must never see that sign-in. So the two never share a place. The AI's program (`claude` or `codex`) runs outside the sandbox, in an empty folder made for the change, with all its own tools turned off: it cannot read a file or run a command by itself, and your settings, plugins, hooks and MCP servers are left out. The only tools it gets are five of ours: `run`, `read`, `write`, `edit` and `plan`. The first four act inside the sandbox described above, on the clone. They listen on this computer only, behind a key drawn for each run.

So the agent installs packages, runs the checks, starts the app and reads the history like a developer would, and an install script or a test that goes looking for a sign-in finds an empty home and no way to reach the program that holds it.

The limits of this arrangement:

- The code of the app reaches the public internet while the agent works: it can send away what is in the app's own repository.
- An address you type on an app's page may be on your home network or on another port: it is visited as typed, and while its picture is taken that page reaches it and nothing else there. An address guessed from the app's files or its repository gets no such exception: it is visited, redirects included, only at public addresses on ports 80 and 443, and a private one is not kept.
- Packages from a private registry, or from an address on your home network, cannot be installed.
- What the list above shows is readable. A secret kept in `/nix/store`, or in a folder of programs, is one of those files: do not put one there.
- The sandbox shares the kernel of the system, and the code inside may make namespaces of its own, as browsers and nix do. A hole in the kernel is a way out. Keep the system up to date, and give apps you do not trust at all a virtual machine.
- It limits neither the processor, the memory nor the disk: an app can slow the computer down or fill the disk until the time given to its step ends.
- A public address is reachable even when it leads back to you: a service you put on the internet on port 80 or 443 is seen by the app as by anyone else.
- What the code prints is read by the AI, so a hostile app can try to talk it into something. It can then only do what the sandbox allows, and its change still has to pass every check below.
- Codex still reads your own global `AGENTS.md`.
- With `allowUnsandboxed = true` and no `bwrap`, the agent gets no shell: only its program's file tools (`Read`, `Edit`, `Write`, `Glob`, `Grep`), limited to the clone, `.git` denied. A script it writes to show a bug is not run, so that bug counts as not shown. The app's own checks still run on its change, on your machine, with your files readable.

Text from a repository, advisory, pull request or log reaches the agent escaped (tags turned into plain text), capped in length and with secret-looking values redacted. Your own rules for an app are given to it apart from that text, as orders.

### In a container

The image makes the same sandbox inside the container, and needs two options for it, shown in the [README](../README.md#hosting-it-yourself): `seccomp.json`, which is Docker's default list of system calls plus the six that start the sandbox, and `systempaths=unconfined`, without which a fresh `/proc` cannot be mounted. With them, an app is kept from the sign-ins in `/data`, from the tool and from the other apps, as anywhere else.

They do not make the container a wall between customers. Programs in the container may ask the kernel for namespaces and mounts, which Docker refuses by default because that part of the kernel has had holes. One customer, one virtual machine.

## How a fix is proven

A fix never runs in your checkout. The tool works in its own clone at `$MAINTAIN_HOME/work/<app>`, on a branch `maintain/<kind>-<8 chars of the finding id>` cut from the default branch. Your working tree and index are never touched by a fix.

Before anything runs, the code checks, in this order: the policy mode (`report` does nothing), the app and global pause, `maxAttempts`, `maxFixesPerDay`, the daily agent budget and attempt cap, that no other attempt runs on the app (a lock file; a stale one is taken over), and the backoff since the last attempt. The attempt cap is shared by all apps: the last attempts of the day are kept for the apps that had fewer and have work to start, one each. `maintain fix <finding>` queues past the daily cap but never past a pause. An update you said yes to, made again because the app moved, is the one thing that goes on through a pause, as sending it would. An app whose folder is gone waits for it when nothing of it is online; otherwise the work goes on in the copy of what is online, and home and the app say it.

The proof command is `[verify] command` from `.maintain.toml`, else detected by stack (`bun run check`, `bun run test` or `bun test` for a Bun project with test files, `nix flake check`, `go test ./...`, `cargo test`, `pytest`). Its strength is `strong` when it ran at least one test, `weak` for build or lint only, `none` when nothing was found. An app with no strong command that installs, builds, starts and whose page answers counts as `started`. Only `strong` can go online without you, and `started` at the freedom `everything` alone: there, an app with no checks of its own goes online once it is seen to install, start and open a page neither empty nor in error (`start:look`, which takes a browser on the machine), and nothing more is proven. Its page says so when you choose that level, and offers to add checks first. A step that could not run shows as `not run` in the attempt, the pull request and the web app, and is never counted as passed.

Every command run in a clone (install, baseline, recipe, proof, repair) gets a cleaned environment: `PATH`, locale, `TZ`, `TMPDIR`, the certificate and nix variables, `CI=1` and a `HOME` that is a scratch directory inside `$MAINTAIN_HOME`. `GH_TOKEN`, `ANTHROPIC_*` and everything else in the daemon's environment are left out; the tool's own `gh` and `git push` keep what they need. Proofs, recipes, repairs and the install step also run in a sandbox when `bwrap` (bubblewrap) is on `PATH`, and a fix that runs repository code does not run at all without one: see [The sandbox](#the-sandbox).

The steps, each one an audit event, each gate a row of the attempt's proofs:

1. Baseline: the proof command on the untouched base. A red baseline makes the repair of the checks the next change of the app (`prod/checks`): the finding goes back to `open` without a try counted, and everything the job found waits until the checks pass, whether that repair or someone else mended them. The repair changes the app: a changed assertion, or a changed check script in `package.json`, is red. When it cannot be done it is the one thing that needs you, and saying no to it lets the rest go on. Something you asked for does not wait: with checks that already fail, `gate:proof` holds when no more tests fail, no fewer pass and no new failure is printed, and the change then waits for your yes. A program missing on this computer is what the repair says, and it is looked for again every hour. An app without a lockfile is installed without writing one. The tool also starts the app in the sandbox and opens its first page. With a GitHub remote, a red default-branch CI stops it too.
2. Apply: an update is planned again from the versions on that base, and leaves the list when nothing is left of it. Then the recipe's commands (deterministic fix) or the agent (agent fix), told your rules for the app. When the agent or a `security/vuln` recipe changed `package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml` or a lockfile, the tool puts the lockfiles back to the base's, reruns the install in the sandbox (network on for that one command) and keeps the lockfile it writes in the diff. If that install fails, or the lockfile and the manifest still disagree, the fix is refused with "the lockfile and the manifest disagree after the change" (`gate:lockfile`). What the agent can reach is described in [the sandbox](#what-the-agent-can-and-cannot-reach). A nix `hash mismatch` is repaired by a table rule before the agent is asked; the rule may only edit tracked files that hold the exact hash, never `.git`, `.github`, `.maintain.toml` or a secret file name. When a check or a gate refuses the agent's work, its output goes back to the agent, up to three times, inside the time of the change (20 to 60 minutes, by its kind) and its budget; then the change ends as `gave_up`. When a recipe fails, or a gate the agent can mend refuses its work, the agent takes over the same way with what went wrong. For a deps or security recipe it may then edit the app's own code too; for any other it stays in the recipe's paths, plus the files the repair rule edited.
3. Gates, all required, in this order:
    1. `gate:paths`: the diff stays inside the paths allowed for the finding. A recipe fix may touch what the recipe lists. An agent fix may touch the manifests, lockfiles and source files of a deps or security finding, the workflow files and source of a CI finding, `README*` and `docs/` for a missing README. Nobody may touch `.git`, `.maintain.toml`, a secret file name or a path outside the repository, and a workflow file is only allowed for a CI finding;
    2. `gate:size`: the diff stays under `maxChangedLines` and `maxFiles`, lockfiles not counted;
    3. `gate:tests-kept`: no test file deleted, no test newly skipped;
    4. `gate:no-secret`: no known shape of a key in the added lines, and no value written for something named password, secret, token or key (in tests, examples and docs, only a long one counts). It needs no other program; `gitleaks` looks through the whole app, and the app's page says when it is missing;
    5. `gate:older`: no package goes back to an older version than the one online. Only an undo may lower one;
    6. `gate:test-integrity`, only when an agent wrote any part of the diff: it counts `expect(`, `assert` and `t.Error`/`t.Fatal` per test file before and after. A modified test file or snapshot is flagged amber ("the agent changed 2 test files"); a deleted test file, fewer assertions or a changed snapshot is red, unless the finding is a red CI run naming that file, which stays amber;
    7. `gate:proof`: the proof passes, with at least as many passing tests as the baseline, and `gate:start`: an app that opened before the change still opens;
    8. `gate:detector-clean`: the finding's own detector no longer reports it on the clone. For a red CI run it reruns the proof command; for a missing workflow it checks that a workflow file exists and parses with a trigger and jobs;
    9. `gate:no-new-findings`: a scan of the clone by every detector shows no new finding at medium or higher than a scan of the base (a missing-workflow fix on an app with no GitHub remote does not count its own "workflows can never run" finding);
    10. `gate:rules`, only for an app with rules: the AI reads the finished change against all of them, whoever made it. The code alone may say that a rule is broken only when the whole rule is one plain ban on a package or a file ("Never touch server.js") and that one moved or changed; any other wording goes to the reading, and the code never says that a rule is kept. One reading is remembered for the exact content and the exact rules; it is made again before the change is sent when either changed, and for a robot's pull request or a commit someone added. When a rule breaks one part of an update, the update is made again without it, and an update kept whole is not offered. A change refused for a rule that still stands never goes online alone until it has been online once: its next try waits for a yes, with the rule named. When the AI cannot read them, the change waits.
4. A gate after a red one shows `not run`. Any red gate deletes the branch and records `failed_gate` with the failing proofs; the finding goes to `gave_up`, and waits for the owner. It goes back to `open` only when the next attempt has something new: the agent was away and a recipe failed, the agent's process failed, or an error stopped it. The next attempt is given what went wrong. A given-up update opens again when a scan plans it differently, such as for a newer version. `maintain fix` says `fix refused: <the gate in plain words>` and exits 1.
5. All green: one Conventional Commit naming the finding, with the commit it proved recorded as the attempt's `head_sha`.

`start:look` compares the page the change is seen on, and the first page, before and after it: as a browser shows them (the text, pictures and fields the eye can see once the page has been scrolled through, so nothing with no opacity, no display, no size, a clip that leaves none of it or a place off the page; the picture itself; the errors their scripts raise; the files of their own they ask for and do not find), or by the served text without a browser. A page that is now blank or nearly, whose first screen went from something drawn to one flat colour whatever its words, that shows less than half its text, asks for a style, script, picture or font of the app that is missing and was not before, shows an error in place of its words, asks for a login, or raises an error it did not raise before keeps the change waiting at every freedom. It also reads the painted pixels, screen by screen down to the end of the picture and never past the first 8000 pixels, at 1280 by 800: each line of text is shot with and without its letters, and counts as unreadable when almost none of it differs enough (a contrast of 1.35, far under any accessibility rule), when an opaque sheet lies over it, or when other text of a like size is laid over it. A line read on one screen is read, so what a sticky header passes over is not counted, nor what a banner or a bubble at the foot of the screen hides, the back of a flipping card, or text put aside for screen readers or marked `aria-hidden`, or a slide waiting under another of its stack (the two absolutely placed with the same box, each with a `z-index`, the upper one opaque and holding text). Text drawn at under a tenth of its opacity counts as unreadable only when the same words could be read before; with no opacity at all it is not counted. Four more unreadable letters than before keep the change waiting; with no page before, only more than half of them. When the page's styles answer to `prefers-color-scheme` or declare a dark scheme, it is read again in the dark, against the dark page before, or the light one if there was none; when the doubt is about the dark, the two pictures kept are the dark ones. A dark mode switched any other way (a class, a button, a script) is not seen. Nothing else of the layout or the colours is compared, and a phone's width is not read. The text of an `iframe`, and what an area that scrolls by itself holds under its first screen, are not read. A page that could not be measured, or whose text is mostly inside web components, counts as not seen; what a component keeps closed (`mode: 'closed'`) cannot be told from here. The same comparison is made again when the app moved before the change is sent. Without a browser it is recorded as not run: a change of an app with no strong checks then waits, one proven by the app's own checks goes on, and both say that the page was not seen.

With a chromium or Chrome on the machine, a change that alters what is seen gets a picture before and after, taken by starting the app in the sandbox at the page concerned, and an app with an address gets a picture of it once a day. An app without one is started in the sandbox as it is online, and its first page is its picture until the next version; this runs beside the looks and the changes, uses no AI and holds nothing back. Without a browser, for an app with no page or one that does not start, the window shows a drawing and the app's page says why. A change's two pictures also give the place where it happens, at a computer's and a phone's width: the browser tells what each text, picture and field of the page holds and how it is drawn, and the place is where one of them came, went or changed, with what stands around it. What differs between two loads of a same version is left out, and so is what was only pushed or resized by another change; the pictures then confirm that the change shows. Of several places, the one with something to press or fill in comes first. There is none when nothing seen changed, when most of the page differs or when the piece would be taller than a screen shows, and a change seen at a phone's width alone says so. An app with an address also keeps its page as it is online at both widths, and its page's data lists what the last check really did: the first page opened, a copy started, the app's own checks. Nothing is booked, sent or paid to check it.

Then it proposes or merges, failing closed:

- With a GitHub remote and a signed-in `gh` it pushes the branch and opens a pull request whose body lists what was found, the fix, the proofs, the diff stat and how to undo it. On any other remote it pushes the branch there.
- It merges alone only when the policy mode is `auto`, the kind is in `autoMerge`, the proof is `strong` (or `started` with the freedom `everything`), every gate is green and none is amber, and the pull request checks are green (or the repo has no workflow). What an agent wrote passes the same proofs and is treated the same; `[policy] agentAutoMerge = false` keeps it proposed. The freedom of the app decides the rest: `ask` puts nothing online alone, `small` puts proven updates and repairs online, `everything` also proven new things. At every freedom, a change that touches payments or personal details waits for a yes ([how that is told](#payments-and-personal-details)). `propose` is the freedom `ask`, `auto` is `small` or `everything`. An app has neither until you choose. Default `autoMerge`: `*` (every kind of its own change), plus patch or minor robot pull requests and the closing of dead ones. Your config overrides all of it.
- Accepting a change, or the app's freedom, sends it to the default branch of the app's remote: through the pull request, or by a plain push that is never forced. When the app moved since, the change is put on top of what is there and every gate runs again, up to three times. An update made by the tool's own recipe that clashes with what came online meanwhile, such as another update of the same package list, or that no longer passes the checks beside it, is made again from what is online, proven by every gate, and sent under the yes already given. That yes covers the same packages, at the versions you were shown or the newer ones already online, in the files you were shown. Anything else (another package, version or file, a new doubt on the page, a rule that now keeps part of it out, checks that prove less) waits for a new yes, with the reason, unless the app's freedom would put it online by itself anyway; the page names the packages and versions you were not shown. A gate that fails on the update made again asks for no yes: the AI may take over to mend it, and what it mends is judged like any change it wrote. When that does not work, nothing is changed and the page says why: after an error on the way the tool tries again by itself at the time shown, and otherwise it may stop until you ask it to try again or say no. When everything is online already, the change ends there. The yes outlives a restart and a pause, and is spent once: after an undo or a no, nothing goes online again by itself.
- With no remote the change is saved in your repo: on the default branch when no checkout has it open, else on the branch `maintain/saved`, which the next changes build on. The button on the app's page, or `git merge maintain/saved`, brings them into your copy.
- Your own checkout, index and unsaved files are never moved by the tool on its own. When your copy lacks what is online, the app's page says so and offers a button. Pressed, it fast-forwards the checkout, with hooks off, only when the default branch is checked out, is strictly behind, has no uncommitted change to a tracked file, uses no git filter (LFS) and holds no untracked or ignored file that would be replaced. Otherwise the page says which of these stops it and gives a sentence for your own AI.
- A sent change is followed for 24 hours when the app has an address: it is live once the site answers, and it failed when the site stays silent for 30 minutes. For an app with a version endpoint, that check decides (see [Production](#production)).
- `undo` takes the same way back. It works after later changes when nothing they touch overlaps and the checks still pass without it; otherwise it says why and leaves the app as it is.
- `approve` merges what was proven: the branch tip must equal the attempt's `head_sha`. When it moved, every gate runs again on the new tip, with the files someone else changed counted as part of it: the merge is refused with the reason if one is red, and asked for again if all pass. Through a pull request the merge is pinned to that commit. `reject [--reason]` closes it and the finding is not retried without a `fix`. `undo [--reason]` reverts the merge. The reason is stored, shown by `maintain show`, and given to the next agent attempt as data.
- After a merge it did alone, the tool reads the default branch CI for the merged commit. A red run within 24 hours, with no human commit since, reverts it by itself, holds the finding and flags it `needs_you`. A green run closes the watch. An app with no CI has no watch, and the pull request says so. A scan that no longer reports a merged finding does not resolve it while its watch is open, nor for 7 days after the merge, so `undo` and the watch keep working and the web app keeps it under "Done alone" with its Undo.

#### Payments and personal details

What people pay, are charged or get back, and what the app knows of a person, wait for your yes at every freedom. Two things tell such a change, and either one is enough:

- **A list of words**, mostly English, looked for in the title of the change, the names of its files, and the lines it adds or removes outside lockfiles. For a robot's pull request it is looked for in the title, the packages and the lines GitHub shows. It needs no AI, and no answer of an AI lifts it.
- **The AI**, whatever the language of the app, in answers it gives already, so no call is added. The AI that makes a change says whether it touches either one. For an app with rules, the AI that reads the finished change against them says it too, whoever made the change. Only a plain "no" from each AI asked lets the change go alone: a yes, a doubt, or an answer missing or unreadable makes it wait. What the code says of itself is given to the AI as data, never as an answer.

What this does not promise: an AI can be wrong. In an app without rules, the AI that made the change is the only one asked, so the author judges its own work. A change no AI made, in an app without rules, is told by the list alone: an update may only touch the package files its recipe names, a robot's pull request only package files, lockfiles and pinned hashes, and the tool's own repairs only the files they name. A new version of a package can still behave differently inside, and nothing here reads that.

`maintain fix` exits 0 when the fix was merged (`fixed and merged`) or proposed (`fix proposed`), 1 when a gate failed or the attempt errored, and 3 when it was skipped, parked or waits for you. `maintain log` names the proof on each proof event, and `maintain run` reports a skipped fix once per reason, not once per app.

The tool never: modifies your checkout without your press on that button, puts a change online alone on an app with no checks of its own, unless its freedom is `everything` and it is seen to install, start and open, puts something new online alone unless the app's freedom is `everything`, merges on a red default-branch CI, kills or restarts a process it did not start, binds a port in your dev range, opens a GUI or plays a sound, deletes or skips a test to make a fix pass, retries a rejected or reverted fix by itself, or acts while paused. `maintain scan <app>` still works on a paused app.

## Robot pull requests

Those opened by the tool's own [GitHub App](#a-github-app) are not robot pull requests.

A pull request from `dependabot[bot]`, `renovate[bot]`, `github-actions[bot]` or an account in `[policy] botAuthors` is judged by plain code, never by a model, except that the AI reads it against your rules when the app has some. It is safe to merge only when every gate holds, and each gate is shown on the finding in plain words:

1. the author is on the list of robots;
2. every commit on the branch is by that author;
3. only dependency files change: manifests, lockfiles, `flake.lock`, and `.nix` files where every changed line is a pinned hash (no workflow file ever passes);
4. every package moves by a patch or a minor version, read from the manifest and lockfile before and after, never from the title (a `0.x` minor counts as breaking, and a lockfile the tool cannot read is not safe), and none goes back to an older one;
5. every check on the head commit is green, and the default branch CI is green;
6. it is not a draft and GitHub says it can merge;
7. it is older than `[policy] botPrMinAgeHours` (24 by default).

In `auto` mode with `ci/bot-pr:patch` or `ci/bot-pr:minor` in `autoMerge` (both are in the default list) it is squash-merged with `--match-head-commit`, so a push after the judgement stops the merge, then watched for 24 hours like any merge done alone, and reverted if the default branch turns red. Otherwise it is proposed and `approve` does the same merge on the judged commit. `reject` leaves the pull request open and holds the finding. A major update that passes every other gate waits for your yes, under the name of the new version. A red or conflicting pull request, or one that touches a source file, is reported with its reason. None of these merges alone. A yes on a pull request the robot has closed since sets the change aside without a failure. What an open robot pull request moves, and that is offered or will be once it settles, is left out of the program's own [dependency updates](#the-dependencies-watcher), so one change is asked once.

A robot pull request replaced by a newer one from the same author for the same packages, or one whose target file no longer exists on the default branch, is closed with a one-line comment saying why and which pull request replaces it (`ci/bot-pr:close` in `autoMerge`, proposed otherwise). A person's pull request is never closed. The audit log reads, for example, `merged pull request #12 by dependabot (patch update of 3 packages)`.

`[policy] botPrs = "merge" | "propose" | "report"` sets this per app and only lowers what the mode allows: `propose` never merges alone, `report` shows findings and does nothing. Both keys are in the `[policy]` sample under [Commands](#commands). An app with no GitHub remote, or a machine without `gh`, shows nothing.

The `ci/bot-pr` detector is listed with the other [CI detectors](#the-ci-watcher).

## The release watcher

Report and propose only: it never cuts a release, tags or publishes. It reads local `git`, and `gh` for GitHub releases; a repo that never tagged gets nothing. For a monorepo, list the folders holding version files in `.maintain.toml` (default `["."]`):

```toml
[release]
paths = ["packages/api", "packages/web"]
```

| Detector                   | Reports                                                                                                                                                                                                                                                                                                              | Fix                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `release/version-mismatch` | `package.json`, `VERSION`, a flake `version`, `Cargo.toml`, `pyproject.toml` or an Android `versionName` that disagree                                                                                                                                                                                               | deterministic: aligns on the highest one |
| `release/tag-behind`       | user-visible commits since the latest tag, with their count, age and the sum of Conventional Commit types; `info` under 30 days, `low` above. Build-only scopes (`ci`, `deps`, `lint`, `nix`, `release`, `test`…) do not count unless breaking, and a `release` branch holding the latest tag is the shipping branch | none                                     |
| `release/unpublished`      | a tag with no GitHub release, a release workflow red on the tag, or fewer assets than the previous release (compared by name, version numbers ignored); `medium`                                                                                                                                                     | none                                     |
| `release/branch-drift`     | the `release` branch is behind the latest tag                                                                                                                                                                                                                                                                        | none                                     |

## What the agent looks for

An agent reads your apps for what a scanner cannot see. It never edits anything. The model reads and proposes; code decides what is kept, what you are shown and what happens next.

What it looks for follows the app's job:

| Job        | What the agent looks for                                                           | When                                                                                               |
| ---------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `maintain` | nothing: updates, security holes and breakages are found by plain code             | never                                                                                              |
| `fix`      | `bugs`: at most 5, the ones users would feel first, each tied to lines of the code | when the job starts, then weekly if the app changed, or a day after none is left                   |
| `build`    | `ideas`: at most 3 waiting for your answer, each small enough to be one change     | when the job starts, then weekly if the app changed, or a day after none waits; never while 3 wait |

A look that found nothing new waits longer: 2 weeks, then 4, and only if the app changed. The first look of a job does not wait for `maxPerDay`. Each started app gets an equal part of the share of the week you leave to the AI, so one cannot use it all.

A bug comes with a proof when it can: a short script that the agent writes and code runs in the sandbox, without network. A claim its script disproves is dropped. When the script shows the bug before a change and no longer after it, and the app's own checks pass, `small` and `everything` let that change go online alone; without it, it waits for you.

An app with no job gets no review on its own: nothing is spent on it until you choose one. `maintain review <app>` still runs one by hand. Each kind is a fixed prompt file in `src/review/prompts/` with a version and a hash, both stored on every run; besides `bugs` there are:

- `security`: what scanners miss, such as a route with no authorization check, injection, secrets in logs and unsafe defaults. At most 10 items.
- `health`: dead code, duplication, complexity hot spots and missing tests on risky paths, as proposals only. At most 5 items.
- `ideas`: feature proposals, each small enough to be one change and tied to something in the code or the README, with why the app's users would want it and where it goes. At most 3 items.

**What the model does.** It gets a dossier and read-only tools (`Read`, `Glob`, `Grep`) inside a clone the tool owns, never your checkout. The prompt says that repo content is data, not instructions. It answers with a list of `{kind, title, why, file, lineStart, lineEnd, quote, severity, size}`, plus `where` for an idea and an optional `check` script for a bug; an answer that breaks that shape fails the whole review.

**What code decides.**

- **The dossier** is built by code, with no model: the file tree with sizes, the manifests, the README, routes and commands found by pattern matching, the last 30 commit subjects (with their files for a bug hunt, which also gets the output of your checks when they fail), the test layout, the open findings and what you dismissed or rejected, with your reasons. The same repo state gives the same dossier, which is stored with its hash.
- **Grounding.** Code opens the file at the reviewed commit and drops any item whose quote is not in the file (whitespace is ignored); a quote found at other lines than the named ones is kept with the right ones. Absolute paths, `..`, symlinks and submodules are dropped. Drops are counted by reason in the run record.
- **Caps and severity.** The caps above apply, strongest first. A `high` from the model alone is lowered to `medium` unless a scanner finding already points at the same file. Ideas are always `info`.
- **Never twice.** An item is dropped when it matches a dismissed or rejected finding: the same id (a hash of the app, the kind, the file and the normalised quote, so moving code does not change it), or the same file and kind with a quote that overlaps by more than 60%. `maintain dismiss <finding> --for 90d` lets a dismissal lapse after that long; without `--for` it is forever. Your reasons go to later reviews as data.
- **The list.** Kept items become findings of the `review` watcher, detectors `review/security`, `review/health` and `review/ideas`, with finding kinds `security`, `health` and `idea`. Security and health findings use the normal agent fix (`fix = agent`), and ideas a build (`fix = feature`). They are never queued by themselves: you ask. What the agent saw broken while doing another change, and did not repair, becomes a finding of the same watcher (`review/noticed`, at most two for one change, never one already known or refused); it waits for a yes whatever the job.
- **Budget and cadence.** The table above says when; `[schedule] review` sets the weekly step. At most `maxPerTick` per tick (default 1) and `maxPerDay` per day (default 2), except for the first look of a job. `maintain reviews --plan` lists the next planned reviews, through the daemon's `review` schedule, so `maintain due` and `maintain watchers` tell the truth. A monthly dollar cap across all reviews (`budgetUsdPerMonth`, default 20) is checked before a run starts. A usage-limit answer parks reviews and fixes until the reset. Every run is a row of `maintain reviews`: cost, duration, model, prompt hash, kept and dropped counts.

```toml
[review]
maxPerTick = 1
maxPerDay = 2
budgetUsdPerMonth = 20
budgetUsdPerRun = 2
budgetUsdPerBuild = 5
maxBuildLines = 1500
model = "sonnet"
timeoutMinutes = 20
```

`model` and `timeoutMinutes` apply to reviews only; builds run on the same model as agent fixes.

**Building an idea.** `approve` on an idea (CLI, API or the web inbox) queues one agent run in a clone, on a branch `maintain/idea-<8 chars>`. The prompt is fixed: the proposal, the dossier, and "write the feature with its tests, keep the diff small, stop and say so if it needs a decision". The build has its own budget (`budgetUsdPerBuild`) and diff cap (`maxBuildLines`), and passes the same gates as an agent fix: a green baseline, a green proof after, no test deleted or skipped, no secret, and only source, tests and docs touched (a lockfile only when the proposal names a dependency). The result is a proposed branch or pull request with the agent's summary, the proofs and a "How to try it" section; it goes online alone only when the app's freedom is `everything`. `reject --reason` is remembered and given to later `ideas` reviews. Approving a proposed idea afterwards merges it like any other fix.

## Architecture

### Layout

```
src/core/       the shared contract: db, finding state machine, detector type, scan, registry, policy, ctx, events, attempts, meta, recipe
src/detectors/  one folder per watcher (hygiene, security); index.ts lists every detector, one line each
src/review/     the agent reviews: dossier, prompts, grounding, dedupe, schedule, run, build prompt
src/api/        product.ts (every answer the pages get), home.ts, change.ts, setup.ts (reads), actions.ts (what a button does), trials.ts and passage.ts (a change tried in the browser), server.ts (routes); types.ts and queries.ts serve the CLI
src/cli.ts      entry; src/cli/ holds the command dispatch and output formatting
ui/             Svelte + Vite SPA; imports types from src/api/product.ts
tests/          kit.ts (repos, homes, fake ctx, seeding), seed.ts and the unit tests
e2e/            Playwright specs; run.ts enters the nix shell that has the browsers
```

Other briefs add modules beside `src/core/` and keep edits to it additive: a new column or state goes through a new migration (`MIGRATIONS` in `src/core/db.ts`).

### Findings and the state machine

A finding's id is the sha256 of `app id | detector | kind | subject`. `subject` is the detector's stable key for the thing (a package name, a file path and rule), never a version or a date that changes while the problem stays.
Severities: `critical`, `high`, `medium`, `low`, `info`. Fix kinds: `deterministic`, `agent`, `manual`, `none`.

```
open -> queued -> fixing -> proposed -> merged -> reverted -> open
                    |  \-> merged (policy auto-merges)
                    |  \-> needs_you | gave_up
needs_you -> queued       (the owner asked for a fix)
proposed -> open          (the owner rejected the fix)
non-final state -> dismissed -> open
any state but dismissed -> resolved   (a successful run no longer reports it)
resolved -> open          (it came back: same id, first_seen kept, event "reappeared"; a repair that went online stays as a finding of its own)
```

`transition()` in `src/core/finding.ts` is the only way to change `state`; it refuses anything else and writes the event in the same transaction. "Non-final" is every state except `merged`, `resolved` and `dismissed`.
`dismissed` holds while detectors keep reporting the finding, and also when they stop.

The owner's wishes are an `intent` on the finding (`approve`, `reject` on `proposed`; `undo` on `merged`; `fix` on `open` or `needs_you`), set by `setIntent()` from the CLI or the API. The fix runner reads and clears it; setting it does not change `state`.
`attempts` has one row per fix attempt (outcome, proofs, diff, cost), written by the fix runner; the change's page shows the last one under Details for someone who builds apps.
A finding may carry a `recipe` (`src/core/recipe.ts`): the deterministic fix a detector proposes, as commands and the paths they may touch.

Tables: `apps`, `findings`, `events` (append-only: triggers refuse update and delete), `attempts`, `runs`, `meta` (`paused` is the global pause, `shown:<finding>` what you were shown of an update, `yes:<finding>` a yes that still stands).
Counts of "open" findings include every state except `merged`, `resolved` and `dismissed`.

### Adding a detector

1. Write `src/detectors/<watcher>/<name>.ts` exporting a `Detector`:

```ts
export const myDetector: Detector = {
    id: 'deps/outdated', // watcher/name, part of every finding id
    watcher: 'deps', // security | deps | ci | hygiene | review
    title: 'Dependencies are current',
    applies: (app) => app.stacks.includes('bun'),
    async run(app, ctx) {
        // read the world only through ctx, return what is wrong now
        return [{ kind, subject, severity, title, detail, evidence, fix }]
    },
}
```

2. Add one line to `DETECTORS` in `src/detectors/index.ts`.
3. Test it with `fakeCtx` and fixtures recorded once from the real tool (`tests/fixtures/`).

`scan()` runs each applicable detector, records a `runs` row, upserts what it reported and resolves what a successful run no longer reports. A detector that throws or times out records the error and resolves nothing.
Two scans of an unchanged repo give the same findings table and no new events.

### The ctx rule

Every side effect goes through the injected `Ctx` (`src/core/ctx.ts`): `exec(cmd, args, opts)` (no shell string, a timeout, captured output), `fetch`, `now()`, `readFile`, `glob`, `cache` (24 h feed cache under `$MAINTAIN_HOME/cache`), `log`. `realCtx()` is the real one; `fakeCtx()` records calls and replays fixtures (exec keyed by the command line, fetch keyed by URL, files in memory).
No global clock, no `process.env` reads in detectors, no network or real `gh`, `claude` or `nix` in tests.

### The dependencies watcher

`maintain scan --watcher deps` runs these detectors (plain code, no model call; registry and tool output go through `ctx`):

| Detector                 | Reports                                                                                                                                                        | Severity                   | Fix                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------- |
| `deps/flake-input-stale` | a direct `flake.lock` input older than `flakeMaxAgeDays` (30); inputs it brings that are older too are listed in `evidence.alsoOld` ("also old, brought by …") | low, medium past 90 days   | deterministic                                                          |
| `deps/outdated`          | per manifest and class (`patch`, `minor`, `major`), the packages behind their latest release: Bun/npm/pnpm, Go, Rust, Python (uv)                              | info, low for major        | deterministic for npm and for patch and minor; agent for other majors  |
| `deps/lockfile-missing`  | `package.json`, `pyproject.toml` with dependencies, or a binary `Cargo.toml` with no lockfile                                                                  | medium                     | deterministic                                                          |
| `deps/lockfile-drift`    | a `package.json` dependency absent from, or with another range in, `bun.lock`, `package-lock.json` or `pnpm-lock.yaml`                                         | medium                     | deterministic                                                          |
| `deps/nix-hash-stale`    | a `.nix` file pinning a fixed-output hash (`outputHash`, `npmDepsHash`, `cargoHash`, `vendorHash`) whose lockfile changed in a later commit than the hash      | low, medium on `prod`      | deterministic: the repo's own refresh script, else a placeholder build |
| `deps/runtime-eol`       | a runtime pin (`.nvmrc`, `engines.node`, `.python-version`, `requires-python`, `go` directive, `rust-toolchain`) past end of life                              | medium, high past 6 months | agent                                                                  |

An `outdated` finding has `evidence.class` and one entry per package with `current`, `wanted` (highest in-range release), `latest`, `target` and its release date. Versions come from the npm registry, crates.io, PyPI and `go list -m -u`; `0.x` minor bumps count as `major`.
**Cooldown:** a release younger than `minReleaseAgeDays` (5) is never the target; it is listed under `evidence.waiting` with its release date (the age is logged, never stored, so the evidence does not change from one day to the next). `isCooledDown()` in `src/detectors/deps/cooldown.ts` is the helper the security fixes skip.
**Recipes:** a deterministic finding carries `recipe` (`{ commands, allowedPaths }`), plain data the fix runner executes; recipes pin the exact cooled target (`bun add pkg@1.2.3`, `go get mod@v1.2.3`), so a fresh release is never pulled in. Nothing here runs them.
`src/detectors/deps/eol.json` is the end-of-life table from endoflife.date with the date it was taken; a test fails once it is 180 days old.

```toml
[deps]
flakeMaxAgeDays = 30
minReleaseAgeDays = 5
```

### The API

`maintain start` answers JSON under `/api`: `GET /home`, `/projects/:id`, `/changes/:id`, `/changes/:id/runs/:run`, `/setup`, `/ai`, `/ways-in`, `/ways-in/:id`, `/repositories`, `/github`, `/pictures/:name`, `/idle`, `/push` (whether this browser can be told), `/export`, and the event streams `/live` and `/changes/:id/live`; `POST` routes do what a button of the web app does, `/together` the same yes on several changes at once, `/push`, `/summary` and `/mail` what the page's choices about being told do. Their shapes are the types of `src/api/product.ts` (`GetRoutes`, `PostRoutes`).
A POST needs the header `x-maintain: 1` and an `Origin` that matches the host, so another site open in the browser cannot trigger one.
A request whose `Host` is not loopback is refused while the server is bound to loopback, which stops DNS rebinding.
Errors are `{ "error": "..." }` with 400, 403, 404 or 409.
`canStop` on a change says whether `POST /changes/:id/stop` can still keep it off your app; read it again on each event of `/live`. It is true while it is being made, and on its way online until it is being sent. A stop then ends as a no, which also closes what was opened on GitHub, after a restart too. While `canStop` is true and the work is ending, `stopping` says so. From the moment it is sent, `stop` and `refuse` answer 409; once online, `canUndo` says whether `undo` can take it back.
Each entry of `needsYou`, and each of its `same`, has `versions`: what is updated and from which version to which, such as `react from 18.2.0 to 19.0.0 in web`, naming three packages and counting the rest. It tells apart two changes that read the same; `null` when the change updates nothing.

### The test kit

`tests/kit.ts` works under bun and under Playwright's node:

- `makeRepo({ files, commits, remote })` builds a git repo in a temp dir, with a local bare `origin` when asked.
- `makeHome()` gives a temp `MAINTAIN_HOME` (and config and state dirs); `cli(home, args)` runs the CLI against it.
- `fakeCtx({ files, exec, fetch, now })` is the recording fake.
- `seed(home, { apps, findings })` writes findings in any state, with attempts and proofs, straight into the database (`tests/seed.ts` does it in-process with `seedDb(db, spec)`).

### The security watcher

`maintain scan --watcher security` runs five detectors, all plain code: the same repo gives the same findings, with no model call. It needs `osv-scanner` and `gitleaks` on `PATH` (the nix package and dev shell provide both); a missing binary or an unreachable API is a failed run with its error, never an empty result, and it resolves nothing.

| Detector                  | Finds                                                                                                                                                                                                                                                                                                                                                           | Severity                        | Fix                                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `security/vuln`           | known vulnerabilities in tracked lockfiles (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `go.mod`, `Cargo.lock`, `uv.lock`, `requirements.txt`), one finding per lockfile listing its packages (`evidence.packages`), plus a `vuln-major` finding for what only a major bump or an override fixes                                                         | ranked, see below               | `deterministic` if a fixed version exists in the same major, `agent` if only a major bump fixes it, `manual` if none does |
| `security/secret`         | secrets in tracked files (gitleaks), one finding per file and rule                                                                                                                                                                                                                                                                                              | `high`                          | `manual`                                                                                                                  |
| `security/secret-file`    | tracked files that should not be: `.env` and `.env.*` (not `.example`, `.sample`, `.template`), `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, `*.p12`, `*.keystore`, `credentials.json`, `service-account*.json`                                                                                                                                                    | `high`                          | `manual`                                                                                                                  |
| `security/history-secret` | the gitleaks scan over git history, only with `[security] history = true`; the finding says the secret needs rotating                                                                                                                                                                                                                                           | `high`                          | `manual`                                                                                                                  |
| `security/workflow-risk`  | one finding per app listing its workflows and rules: `pull_request_target` with a checkout of the pull request head, `permissions: write-all`, a secret echoed in a `run` step. Third-party actions used by a tag or branch are one separate `info` finding per app (`unpinned-actions`), with a recipe that pins each to its commit, resolved through `gh api` | `high`, `low`, `medium`, `high` | `manual`                                                                                                                  |

Severity comes from code, advisory by advisory, and each package and group takes its worst advisory. The rules apply in this order, and `evidence.severityRules` and each package's `rule` name the one that set the final severity: `cvss` (highest CVSS score), `notice` (an "unmaintained" notice is `info`, not a vulnerability), `kev` (a CVE in CISA's Known Exploited Vulnerabilities list is `critical`), `epss` (probability 0.1 or more raises one step), `other-platform` (an advisory limited to Windows lowers two steps), `build-tool-dos` (a denial of service in a development-only tool lowers one step) and `dev-only` (a development-only dependency lowers one step and never ends above `medium`). Runtime packages list before development ones and direct before transitive in `evidence.packages`, each with its installed and fixed versions, the direct dependency that brings it in and its advisories. The group's id stays the same while its packages change; each change writes a `members_changed` event saying what entered and left. Old per-package findings are resolved with a `grouped` event pointing to the group. The recipe bumps each direct dependency to its smallest fixed version in its major, lets the lockfile refresh pick fixed transitive versions, and refreshes the nix fixed-output hash when the app's flake pins one. The two feeds are cached for 24 hours under `$MAINTAIN_HOME/cache`; a feed that fails leaves the CVSS severity and says so. `maintain show <finding>` prints each package, advisory and rule.

```toml
[security]
allow = ["tests/fixtures/**"]   # paths no security detector reports
history = false                 # true turns on security/history-secret
```

What it never does: it never reads the content of `.env` files (`secret-file` looks at names from `git ls-files`, and gitleaks is told to skip them), never scans untracked or ignored paths, and never stores or prints a secret: a secret finding holds the rule, the file, the lines and `[redacted]`.

### The CI watcher

Reads GitHub only through `gh` (`gh api` read calls) and skips an app whose `origin` is not on github.com. A `gh` that is missing or logged out makes the run fail with `gh is not installed` or `gh is not logged in: run \`gh auth login\`, or connect GitHub again`.

| Detector                | Reports                                                                                                                                                                                                                                                                                                                                                                                   | Fix                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `ci/red`                | the latest completed run of a workflow on the default branch failed for at least 30 minutes; `high` on a `prod` app, else `medium`                                                                                                                                                                                                                                                        | by failure class, below                                                           |
| `ci/flaky`              | red then green on the same commit at least twice in a workflow's last 20 runs; `low`                                                                                                                                                                                                                                                                                                      | none                                                                              |
| `ci/missing`            | tests or a flake with `checks` and no workflow; `medium`                                                                                                                                                                                                                                                                                                                                  | deterministic: writes `.github/workflows/ci.yml` built from the repo's own checks |
| `ci/not-running`        | a remote with workflows and commits but no run in 60 days (a missing remote is `hygiene/no-remote`'s)                                                                                                                                                                                                                                                                                     | manual                                                                            |
| `ci/silent`             | workflows, commits in the last 7 days, no run created in 7 days (billing, disabled Actions); `high`                                                                                                                                                                                                                                                                                       | manual                                                                            |
| `ci/stale-pr`           | open pull request untouched for 14 days; a bot pull request with green checks is named mergeable                                                                                                                                                                                                                                                                                          | none                                                                              |
| `ci/bot-pr`             | one finding per open robot pull request, judged by the [gates](#robot-pull-requests): safe (merged alone or proposed), a new major version (proposed), dead (closed or proposed), or waiting for you with the first failing gate as the reason; red for more than 3 days names the failing check (`medium` after 7 days)                                                                  | `merge-pr` for a safe, major or dead one, else none                               |
| `ci/update-branch-red`  | a workflow failed its last 3 runs in a row on a non-default update branch (`update/…`, `bump/…`, `bot/…`); reported once per branch; `medium` on a `prod` app, else `low`. When the log shows a stale nix hash or a frozen lockfile that is out of date, the fix refreshes it on that branch (proposed, merged into the branch); otherwise `evidence.failingSteps` names the failing step | deterministic for those two causes, else none                                     |
| `ci/deprecated-runtime` | a Node or action deprecation annotation on the latest run, even when green; `low`                                                                                                                                                                                                                                                                                                         | agent                                                                             |

`ci/red` classifies the failed log with the table in `src/detectors/ci/classes.ts`; the class is in the finding's title and `evidence.class`. The log tail in the evidence is the last 60 lines of `gh run view --log-failed`, with secrets redacted (`redact.ts`).

| Class               | Match                                                        | Fix                                                                                            |
| ------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `nix-hash-mismatch` | `hash mismatch` with `specified:` and `got:`                 | deterministic: `sed` replaces the specified hash in the file `git grep` finds; agent when none |
| `lint-format`       | prettier, oxlint, eslint, biome, gofmt, ruff output          | deterministic when `package.json` has `lint:fix`, `fix` or `format:write`; else agent          |
| `oom`, `infra`      | exit 137, `Killed`; runner lost, rate limit, network timeout | none: rerun                                                                                    |
| `e2e-timeout`       | Playwright timeouts                                          | none (`flaky`) when a rerun of the same commit passed, else agent                              |
| `permissions`       | `Resource not accessible by integration`                     | manual, with the `gh api` call in `evidence.ghCall`                                            |
| `unknown`           | anything else                                                | agent                                                                                          |

### The hygiene watcher

Local `git` only, except `no-license`, which asks `gh` whether the repo is public or private.

| Detector               | Reports                                                                   | Severity                           | Fix                                       |
| ---------------------- | ------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------- |
| `hygiene/no-readme`    | no README at the root                                                     | low                                | none                                      |
| `hygiene/no-remote`    | no `origin`: nothing backs the repo up                                    | medium                             | none                                      |
| `hygiene/unpushed`     | commits on the default branch missing from origin for more than 3 days    | low                                | none                                      |
| `hygiene/dirty`        | uncommitted files whose mtime is more than 7 days old                     | info                               | none                                      |
| `hygiene/no-license`   | GitHub repo without a LICENSE                                             | low when public, info when private | none                                      |
| `hygiene/no-gitignore` | no `.gitignore`                                                           | low                                | deterministic: copies a template by stack |
| `hygiene/large-file`   | a tracked file over 10 MiB                                                | low                                | none                                      |
| `hygiene/stale`        | no commit for 90 days on a `prod` or `side` app; suggests tier `archived` | low                                | none                                      |

### The tier guess

`guessTier()` in `src/core/tier.ts` proposes a tier from signals. `prod` needs evidence of a deployment: a deploy config (`railway.json`, `fly.toml`, `vercel.json`, …), a Dockerfile, a workflow named `release` or `deploy` that ran in the last 90 days (read through `gh`), a homepage in `package.json` or on the GitHub repo, or another registered repo whose `flake.nix` names it as an input. No commit for 90 days gives `archived` (unless such a workflow ran meanwhile); anything else is `side`. `maintain add` and `maintain discover` store the guess and its reasons (`maintain apps` and the discover table show them). A `tier` in `.maintain.toml` always wins.

Try it on a repo without touching it: `MAINTAIN_HOME=$(mktemp -d) maintain add . && maintain scan --watcher ci && maintain findings`.

### Checks

`bun run dev` builds the web app and starts a dry run on invented apps, on a free port, with a link that signs you in. Its folder is removed when it stops.

`bun run check` runs lint (oxlint), typecheck (tsc and svelte-check), the format check, `bun test` and the UI build. `bun run e2e` builds the UI and runs the Playwright specs in chromium at 1280×800 and 390×844; off CI it enters `nix develop .#e2e` for the browsers.

`bash scripts/ci-replay.sh` replays what `.github/workflows/ci.yml` runs on the last commit of the branch: a clean `git archive` copy, an empty `HOME`, a `PATH` holding only bun, node, git, bash and coreutils, `CI=true`, two CPUs, then `bun install --frozen-lockfile && bun run check` and the workflow's e2e command. It prints both exit codes and exits 0 only when both are 0; set `PLAYWRIGHT_BROWSERS_PATH` to a Playwright browsers folder where the workflow's `playwright install` step cannot run.

## Where it comes from

The idea, in the owner's words (in French):

> Maintenance des apps.
>
> Nouveau projet qui permet d'automatiquement maintenir ses apps vibecodées avec l'IA. Ça fait la maintenance.
>
> Je pense qu'on devrait lancer quelque chose d'encore plus loin, pour avoir toujours des agents connectés en background sessions qui effectuent des tâches spécifiques. Par exemple ça peut faire la cybersécurité et ce genre de choses. En fait c'est du always-on pour offload le travail qu'on n'a pas envie qu'un humain fasse, surtout à notre époque où on peut faire un nombre illimité d'apps avec l'IA.
>
> Mais il faut au maximum avoir une partie très déterministe aussi : c'est ce qui fait toute la différence entre un wrapper GPT et une vraie app.
>
> ---
