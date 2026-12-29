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
docker run -d --init --name maintain --restart unless-stopped -p 127.0.0.1:4680:4680 -v maintain-data:/data --security-opt seccomp=seccomp.json --security-opt systempaths=unconfined --security-opt no-new-privileges --cap-drop ALL maintain
docker logs maintain    # the link is in there
```

To look around first, add `--dry-run` to `start` (with Docker, add `start --host 0.0.0.0 --no-open --dry-run` at the end of the `docker run` line): the page opens on a copy of what the program knows, and nothing you press changes anything. Started from its source code (`bun src/cli.ts start`), it is a dry run unless you add `--live` or systemd starts it as a service, which works for real. `bun run dev` opens it on invented apps, removed when it stops.

The container starts again with the machine and after a failure. Outside it, you need `git`, and `bubblewrap` to change anything. Pictures of your apps, and seeing a page before and after a change, need Chromium or Google Chrome: without one, a change to an app whose own checks pass can still go online alone, and its page says that the app's page was not seen. `gh` adds GitHub, `gitleaks` the search for passwords already in an app, and `osv-scanner` known security holes. When one of the last two is missing, the app's page says so.

On the page, choose an app: one of your GitHub repositories, the address of any git repository, or a folder of this computer. An address is copied under the tool's own data directory, and the work happens on that copy. A folder stays where it is, and nothing in it changes by itself: once a change is online, a button on the app's page brings it there, only when nothing in the folder would be lost. Otherwise the page says why, with the words to give to the AI you build with. The app's web address is guessed from the repository and can be corrected.

GitHub is reached through your own `gh` sign-in, and other git servers through your own git sign-in. To use short-lived tokens instead, name a file or a command that gives one, in `config.toml` (or `MAINTAIN_GIT_TOKEN_FILE`, `MAINTAIN_GIT_TOKEN_COMMAND`):

```toml
# $XDG_CONFIG_HOME/maintain/config.toml
[git]
tokenCommand = "get-a-token"   # or tokenFile
```

The command prints a token, or `{"token": "...", "expires_at": "..."}`, and is asked again when it expires. The token is for github.com, and is never written into a copy or a log.

On a machine you host, GitHub can also be reached through [a GitHub App of your own](docs/reference.md#a-github-app), which stands in for the sign-in of the machine and says when something changes.

An app that does not start is said so, and repaired when its job allows it. One that only lacks a setting (an environment variable) is named with it: give the value on the app's page. It stays on your machine and is never shown to the AI.

## On Ubuntu

For the second way above, on a fresh machine:

```sh
sudo apt install -y git unzip curl
curl -fsSL https://bun.sh/install | bash    # then open a new terminal
```

Ubuntu stops programs from making the separate space your apps' code runs in, so nothing can be changed until it is told to let bubblewrap do it. This installs bubblewrap and turns on Ubuntu's own rule for it. The protection stays on for every other program, and the rule is still there after a restart:

```sh
sudo apt install -y bubblewrap apparmor-profiles && { [ -e /etc/apparmor.d/bwrap-userns-restrict ] || sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict; } && sudo systemctl reload apparmor
```

Ubuntu 26.04 has the rule on already: there, `sudo apt install -y bubblewrap` is enough. The page notices within a minute, without a restart.

For pictures of your apps, install Google Chrome (x86_64 only). Ubuntu's own Chromium is a snap, which cannot run inside that separate space:

```sh
curl -fsSLO https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && sudo apt install -y ./google-chrome-stable_current_amd64.deb
```

## Your AI, and who pays

The agent is Claude Code or Codex, installed by you. If it is not signed in, the page does it: with your Claude or ChatGPT plan, or with an API key. You pay them, on your plan or your key; this tool sells and resells nothing.

On a plan, no new work starts on any app once 60 % of your plan's week is used, your own use included; you can move that mark. With a key, it stops at a daily amount in dollars (5 unless you change it). It also makes at most 5 changes a day on an app by itself, those that wait for your yes included, and at most 60 tries a day over all your apps, those that came to nothing included. The last tries of the day are kept for the apps that had fewer. When a limit is reached, the page says which one and when the work goes on; what you ask for is never counted. Keys and the choice of engine are in [The AI](docs/reference.md#the-ai-claude-codex-or-a-key).

## Three jobs

Each app has one, and you can change it at any time.

- **Maintain**: security holes closed, breakages repaired, dependencies kept up to date.
- **Fix**: breakages repaired, and the app read for the bugs its users would feel first.
- **Build**: what you ask for, ideas you say yes or no to, breakages and security holes.

## Three freedoms

How much goes online without asking you:

- **Ask**: nothing. Every change waits for you.
- **Small**: updates and repairs that are proven go alone; anything new waits.
- **Everything**: new things go alone too. An app with no checks of its own goes online alone here, and only here: it has to install, start and open a page that is neither empty nor broken in the ways listed below, and nothing more is proven. That takes Chrome or Chromium on the computer; without one, its changes wait. The app's page says so, and offers to add checks first.

At every freedom, a change to what takes payments or holds personal details waits for your yes ([how it is told](docs/reference.md#payments-and-personal-details)). An app added from the page starts on **Small**, called Repairs there.

No freedom skips a proof. A bug the agent found goes alone only when a check shows the bug before the change and not after it.

## Told when it needs you

Press **Tell me when something needs me** and your phone or computer gets a notification; nothing to install. A summary each morning can be turned on, by notification or by mail. [How it works](docs/reference.md#told-on-your-phone-or-by-mail).

## How a change is proven, and undone

A change is made in the tool's own copy. The app's own checks run before and after it, what it adds is scanned for passwords and keys, and it must bring no new problem. When the app's checks passed before the change and fail after it, the change is thrown away. An app with no checks of its own is installed, started and opened instead, and its changes wait for you unless you chose **Everything**.

The page of an app is also opened in a browser before and after the change, checks or not. Words the page holds and hides do not count. When it is now blank or nearly one flat colour, lost most of its text, shows an error in place of what was there, asks for a file of the app that is not there (a style, a script, a picture, a font), or fails in a way it did not before, the change waits for you whatever the freedom, and its page says what was seen beside the two pictures, taken in the dark mode when that is where it is wrong. A page that says something else, because you asked for it, passes. It also waits when text that could be read no longer can, because it took the colour of what is behind it or something was laid over it, in the dark mode too when the page has one. That is read on a computer's screen, not a phone's. The rest of the looks (colours, spacing, where things sit) is not judged, so look at the two pictures; Undo takes it back.

An app can have rules, in your own words ("Never touch the prices"). The AI reads every finished change against them before it is shown to you or sent, whoever made it, and again when a rule or the change is new. What breaks one is left out. A change refused once for a rule waits for your yes afterwards, even when a later reading lets it through. When the AI cannot read them, the change waits. An app without rules costs nothing for this.

Online means sent to the default branch of the app's remote. What happens is followed, and a change that is online can be undone for 7 days: the reverse change goes the same way, and later changes stay. When a later change needs it, nothing is undone and the page says why. Every step is kept in a log that cannot be edited. The rules in full are in [How a fix is proven](docs/reference.md#how-a-fix-is-proven).

## What the agent can and cannot reach

The app's own code (installing, testing, building, and all the agent runs) runs in a sandbox, on a copy of the app. It is shown the system's programs, the languages you installed and that copy, and nothing else: not your home folder, a sign-in, a token, another app or the tool's data, wherever you keep them. It has no network unless a step needs it, and then it reaches public web addresses only, never your computer or your home network. What it leaves behind is checked before it becomes a change, and nothing it wrote is run outside.

What this does not stop: code that has the network can send away the app's own files; programs and files that every user of the computer can read under `/usr` or `/nix/store` stay readable; and the sandbox shares the system's kernel, so a hole in the kernel is a way out. For apps you do not trust at all, use a machine or a virtual machine kept for that. Details and limits: [The sandbox](docs/reference.md#the-sandbox).

## Hosting it yourself

The image holds everything, Claude Code and Codex as their vendors publish them, and runs as a user that is not root. All its state is in `/data`: keep that volume and you keep the install, sign-ins included.

The sandbox of the apps is made inside the container, and Docker refuses that by default. Two options allow it:

- `seccomp=seccomp.json` is Docker's own list of allowed system calls plus the six the sandbox starts with (`clone`, `mount`, `pivot_root`, `sethostname`, `umount2`, `unshare`). The file is in this repository, and the path is the one on the computer where you type the command.
- `systempaths=unconfined` shows the container the parts of `/proc` and `/sys` that Docker hides. The tool runs there as an ordinary user, who cannot change them.

`--init` is needed: without it, a program that outlives the one that started it is never cleared away, and they pile up in the container.

`no-new-privileges` and `--cap-drop ALL` are not needed: they take away rights the tool never uses.

These options loosen the wall between the container and its host. A container with them is not a wall between people who do not trust each other: **a machine shared between customers needs one virtual machine for each of them**. Inside one container, every app is still kept from the sign-ins and from the other apps. To host several people, one machine each, see [docs/hosting.md](docs/hosting.md).

On a host that restricts user namespaces through AppArmor (Ubuntu, Debian 13), add `--security-opt apparmor=unconfined` to the `docker run` line. On Ubuntu 24.04 that alone is not enough, as it holds unconfined programs back too: on the host, also run the command of [On Ubuntu](#on-ubuntu), which turns on Ubuntu's own rule for bubblewrap, the one in the container included.

The page asks for the AI to use and for GitHub. Hosted, it offers an API key alone until you [turn the other sign-ins on](docs/hosting.md#which-ai-sign-ins-you-offer), and GitHub connects through [an App you make once](docs/reference.md#a-github-app). If the container is only for you, you can also sign in inside it:

```sh
docker exec -it maintain claude auth login      # or: codex login --device-auth
docker exec -it maintain gh auth login
```

The page is protected by a token, kept in `/data` or given as `MAINTAIN_TOKEN`; the link printed at start signs you in, once. For another one (a second device, a lost sign-in), run `maintain start` again while it runs (in the container, `docker exec maintain maintain start`). A dry run has its own sign-in: its link comes from `maintain start --dry-run`. Behind a proxy, keep the `Host` header and serve over HTTPS. The link is printed with `127.0.0.1:4680`; `baseUrl = "https://…"` under `[web]` in `config.toml` prints it with your address instead.

For a host that manages the machine, with `Authorization: Bearer <token>` on all but the first:

| Call               | What it does                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `GET /healthz`     | says the program is up, with no login                                                          |
| `GET /api/idle`    | says whether it is working, and when the next work is due, so the machine may sleep until then |
| `POST /api/work`   | looks and works now                                                                            |
| `GET /api/export`  | downloads this install's data, without sign-ins or copies of apps                              |
| `POST /api/delete` | with `{"confirm": "delete everything"}`, erases all of it and stops                            |

## The public page

`bun run site` writes it into `site/dist`, a folder any web host can serve. Give the address it will have, as `SITE_ADDRESS=https://example.com bun run site`, or the previews of its links show no picture. Its name is the program's (`src/core/brand.ts`). Before it goes online, set in `site/settings.ts` the public address its visitors get the code from. The same file turns its address field into the way into a hosted app.

## More

[Reference](docs/reference.md): the command line, settings, schedules, your own jobs, production checks, notifications, and how it is built.

## Licence

[AGPL-3.0-only](LICENSE).
