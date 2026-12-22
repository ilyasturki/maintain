# maintain

Looks after your web apps with your own AI: it repairs and updates them, fixes their bugs or builds what you ask for, proves each change before it goes online, and lets you undo it. One program on your own computer or server, with a web page to follow it.

## Start

One of these, from a copy of this repository. Then open the link it prints.

```sh
nix run . -- start
```

```sh
bun install && bun run build && ./dist/maintain start
```

```sh
docker build -f Containerfile -t maintain .
docker run -d --name maintain --restart unless-stopped -p 127.0.0.1:4680:4680 -v maintain-data:/data --security-opt seccomp=unconfined --security-opt systempaths=unconfined maintain
docker logs maintain    # the link is in there
```

The container starts again with the machine and after a failure. Outside it, you need `git`, and `bubblewrap` to change anything. Pictures of your apps need Chromium or Google Chrome. `gh`, `gitleaks` and `osv-scanner` add GitHub, the password check and known security holes.

On the page, choose an app: one of your GitHub repositories, the address of any git repository, or a folder of this computer. An address is copied under the tool's own data directory, and the work happens on that copy. A folder stays where it is, and your files in it are never touched. The app's web address is guessed from the repository and can be corrected.

GitHub is reached through your own `gh` sign-in, and other git servers through your own git sign-in. To use short-lived tokens instead, name a file or a command that gives one, in `config.toml` (or `MAINTAIN_GIT_TOKEN_FILE`, `MAINTAIN_GIT_TOKEN_COMMAND`):

```toml
# $XDG_CONFIG_HOME/maintain/config.toml
[git]
tokenCommand = "get-a-token"   # or tokenFile
```

The command prints a token, or `{"token": "...", "expires_at": "..."}`, and is asked again when it expires. The token is for github.com, and is never written into a copy or a log.

An app that does not start is said so, and repaired when its job allows it. One that only lacks a setting (an environment variable) is named with it: give the value on the app's page. It stays on your machine and is never shown to the AI.

## Your AI, and who pays

The agent is Claude Code or Codex, installed and signed in by you (`claude auth login` or `codex login`), or given an API key. You pay them, on your plan or your key; this tool sells and resells nothing.

On a plan, no new work starts once it has used the share of your week that you allow (60 % unless you change it). With a key, it stops at a daily amount in dollars (5 unless you change it). Keys and the choice of engine are in [The AI](docs/reference.md#the-ai-claude-codex-or-a-key).

## Three jobs

Each app has one, and you can change it at any time.

- **Maintain**: security holes closed, breakages repaired, dependencies kept up to date.
- **Fix**: breakages repaired, and the app read for the bugs its users would feel first.
- **Build**: what you ask for, ideas you say yes or no to, breakages and security holes.

## Three freedoms

How much goes online without asking you:

- **Ask**: nothing. Every change waits for you.
- **Small**: updates and repairs that are proven go alone; anything new waits.
- **Everything**: new things go alone too.

No freedom skips a proof. A bug the agent found goes alone only when a check shows the bug before the change and not after it.

## How a change is proven, and undone

A change is made in the tool's own copy. The app's own checks run before and after it, the result is scanned for passwords, and it must bring no new problem. If the checks cannot run or do not pass, nothing goes online. An app with weak or no checks gets changes that wait for you.

Online means sent to the default branch of the app's remote. What happens is followed, and a change that is online can be undone for 7 days: the reverse change goes the same way. Every step is kept in a log that cannot be edited. The rules in full are in [How a fix is proven](docs/reference.md#how-a-fix-is-proven).

## What the agent can and cannot reach

The app's own code (installing, testing, building) runs in a sandbox with your home folder, your tokens and the tool's data hidden, and without network unless a step needs it. The agent works on a copy, never on your files. Details and limits: [The sandbox](docs/reference.md#the-sandbox).

## Hosting it yourself

The image holds everything, Claude Code and Codex as their vendors publish them, and runs as a user that is not root. All its state is in `/data`: keep that volume and you keep the install, sign-ins included.

The two `--security-opt` options are what the sandbox inside needs: Docker's default filter refuses to create user namespaces, and its masked `/proc` refuses a fresh one. They loosen the container's own walls, so give it a machine or a virtual machine you trust it with. On a host that restricts user namespaces through AppArmor (Ubuntu), add `--security-opt apparmor=unconfined`.

Sign in once, inside the container, to the AI you use and to GitHub:

```sh
docker exec -it maintain claude auth login      # or: codex login --device-auth
docker exec -it maintain gh auth login
```

The page is protected by a token, kept in `/data` or given as `MAINTAIN_TOKEN`; the link printed at start signs you in. Behind a proxy, keep the `Host` header and serve over HTTPS.

For a host that manages the machine, with `Authorization: Bearer <token>` on all but the first:

| Call               | What it does                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `GET /healthz`     | says the program is up, with no login                                                          |
| `GET /api/idle`    | says whether it is working, and when the next work is due, so the machine may sleep until then |
| `POST /api/work`   | looks and works now                                                                            |
| `GET /api/export`  | downloads this install's data, without sign-ins or copies of apps                              |
| `POST /api/delete` | with `{"confirm": "delete everything"}`, erases all of it and stops                            |

## More

[Reference](docs/reference.md): the command line, settings, schedules, your own jobs, production checks, notifications, and how it is built.

## Licence

[AGPL-3.0-only](LICENSE).
