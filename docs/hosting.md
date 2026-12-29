# Hosting five people by hand

One small server per person, set up by you, until sign-up and payment exist. Every step here is for you, the host. One machine per person is not optional: the options the sandbox needs make a container no wall between two people ([why](../README.md#hosting-it-yourself)).

Tried on 2026-12-28 on a fresh Debian 13 virtual machine with 2 processors and 4 GB, unless a step says otherwise. [What was not tried](#not-tried) is listed at the end.

## What it costs

| For five people                                          | A month, without VAT                                      |
| -------------------------------------------------------- | --------------------------------------------------------- |
| OVHcloud VPS-1 (2 processors, 4 GB, 40 GB), five of them | €22.45, or €24.20 if its backup option cannot be left out |
| Hetzner CX23 (same size), five of them                   | €29.95, and often sold out                                |

These prices were read on 2026-12-28 from comparison sites for OVHcloud ([1](https://infrarabbit.com/prices/vps/ovhcloud), [2](https://vpspricecompare.com/providers/ovhcloud)) and from Hetzner's [price list](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment), not from an order page. A domain name comes on top (price not checked).

The AI is paid by each person on their own account, not by you. With an API key, the program starts no new work once a day has cost $5 (`dailyUsd` in step 4 changes the amount, and the person can too), so about $150 a month each at most.

## What you need

- A server per person with Debian 13, reached by SSH with your key.
- A domain of yours. For each person, a name such as `anna.example.com` whose DNS `A` record is their server's address.
- A copy of this repository on your computer.

In the commands below, `anna.example.com` is the person's name, `SERVER` their server, and the commands run as `root` on it unless they say "on your computer".

## 1. The server

Keep SSH by key only. In the provider's firewall, let in ports 22, 80 and 443 and nothing else.

```sh
apt update && apt upgrade -y
apt install -y docker.io docker-cli docker-buildx caddy unattended-upgrades
```

On Debian 13 this leaves Docker, Caddy (the web server that gets the HTTPS certificate) and the automatic security updates switched on.

## 2. The program

The repository is not published, so send it from your computer:

```sh
git archive --format=tar.gz -o maintain.tar.gz HEAD     # on your computer, in the repository
scp maintain.tar.gz root@SERVER:                        # on your computer
```

```sh
mkdir -p /opt/maintain && tar xzf ~/maintain.tar.gz -C /opt/maintain && cd /opt/maintain
docker build -f Containerfile -t maintain .
docker run -d --init --name maintain --restart unless-stopped -p 127.0.0.1:4680:4680 -v maintain-data:/data --security-opt seccomp=seccomp.json --security-opt systempaths=unconfined --security-opt apparmor=unconfined --security-opt no-new-privileges --cap-drop ALL maintain
docker exec maintain maintain doctor
```

The build took under two minutes and the image is 2.5 GB. In the last command's answer, the line `sandbox` must start with `ok`. Without `apparmor=unconfined`, Debian refuses the sandbox and nothing can be changed.

## 3. HTTPS

```sh
printf 'anna.example.com {\n\treverse_proxy 127.0.0.1:4680\n}\n' > /etc/caddy/Caddyfile
systemctl reload caddy
```

Tried with a certificate Caddy made itself (`tls internal`): signing in, pausing and resuming the work, and the secure cookie work behind it. A real certificate for a real name was not tried.

## 4. What you set up once

The person connects their AI and their GitHub from the page, with no terminal and nothing to send you. Two things have to be ready first.

```sh
printf '[web]\nbaseUrl = "https://anna.example.com"\n\n[ai]\nwaysIn = ["key"]\ndailyUsd = 5\n' | docker exec -i maintain sh -c 'umask 077; mkdir -p /data/config/maintain && cat > /data/config/maintain/config.toml'
docker restart maintain
```

The program's own port is only reachable from the server, and everything in the container is in the volume `maintain-data`.

### Which AI sign-ins you offer

`waysIn` lists what the page offers: `"key"`, `"claude"`, `"chatgpt"`. Without that line, a hosted page offers the key alone. Turn another one on only once you have in writing what stands beside it, as read on 2026-12-28:

| Way in      | What the person does                                                                       | What to have first                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"key"`     | Makes a key on the AI's own site, pastes it once. They pay by use, on their own account    | Your agreement to Anthropic's Commercial Terms, which [their page](https://code.claude.com/docs/en/legal-and-compliance) asks of whoever runs Claude Code for others                                                                                                                                                                                                                                                                                  |
| `"claude"`  | Signs in on Anthropic's own page with their Claude plan, brings back the code it shows     | The same agreement, and [Anthropic's answer](https://www.anthropic.com/contact-sales) that your service may let each person sign in to the unmodified Claude Code this way. Their page forbids a host to collect, keep or pass along sign-ins, and to pay for or resell the usage; it also asks that no built-in way to sign in be taken away, so ask about offering the key alone too. In Europe, their consumer terms cover non-commercial use only |
| `"chatgpt"` | Signs in on OpenAI's own page with their ChatGPT plan, types there the code the page shows | OpenAI's yes. They do not allow it for a paid or hosted service before [their waiting list](https://openai.com/form/sign-in-with-chatgpt-interest/) has answered                                                                                                                                                                                                                                                                                      |

Never sign in for someone, and do not use `claude setup-token`. The page starts the official program, shows the address that program gives, and hands it the code: the sign-in stays where the program puts it, in the volume. A key is checked once with who made it, kept in `/data/config/maintain/keys` (readable by the program alone) and never shown again.

### GitHub

Make [a GitHub App of your own](reference.md#a-github-app), once for each server. After step 5, before you send the person their link, open one yourself, go to `https://anna.example.com/github/setup?public`, press the button and confirm on GitHub. `?public` lets the person's account connect to an App made by yours. The page then shows them "Connect GitHub", and they choose their apps on GitHub.

Without an App, the page can only take apps anyone can read, by their link.

## 5. The link

```sh
docker exec maintain maintain start | sed 's|http://127.0.0.1:4680|https://anna.example.com|'
```

Send the person the `https://anna.example.com/login/…` address it prints.

- The page then asks which AI they use, where their app is, and shows what it will do before anything starts.
- It signs in once, then that browser stays signed in for 30 days. They have nothing else to install or type. After that, or on a second device, make another.
- It stops working when the program restarts.
- An app that previews links may open it first and use it up. If the person sees "This link has already been used", make another.

## 6. Trying a change before saying yes (optional)

The page of a change that is ready can open the changed app, so the person clicks in it before answering. Hosted, that app needs an address of its own. Without this step the "Try it" button is absent and everything else works.

It takes a second domain, not a name under the first: the app being tried is code nobody has approved yet, and a browser shares cookies between the names of one domain. The program refuses a trial address under the domain of its own page: it says so in `docker logs maintain` and leaves the button out.

For that second domain, `example.net` below:

1. Add a DNS `A` record for `*.anna.example.net` with the server's address.
2. Get a certificate for all those names. Let's Encrypt gives one only to someone who can write in the domain's DNS, so Certbot needs a key from your DNS provider. With OVHcloud, whose key goes in `/root/ovh.ini` ([how to make it](https://certbot-dns-ovh.readthedocs.io)); other providers have [their own plugin](https://eff-certbot.readthedocs.io/en/stable/using.html#dns-plugins):

```sh
apt install -y certbot python3-certbot-dns-ovh
chmod 600 /root/ovh.ini
printf '#!/bin/sh\nset -e\ninstall -d -o caddy -g caddy -m 700 /etc/caddy/trial\ninstall -o caddy -g caddy -m 600 "$RENEWED_LINEAGE/fullchain.pem" "$RENEWED_LINEAGE/privkey.pem" /etc/caddy/trial/\nsystemctl reload caddy\n' > /usr/local/bin/trial-certificate
chmod 755 /usr/local/bin/trial-certificate
certbot certonly --dns-ovh --dns-ovh-credentials /root/ovh.ini -d '*.anna.example.net' --deploy-hook /usr/local/bin/trial-certificate
```

3. Send those names to the program, and tell it both addresses:

```sh
printf '*.anna.example.net {\n\ttls /etc/caddy/trial/fullchain.pem /etc/caddy/trial/privkey.pem\n\treverse_proxy 127.0.0.1:4680\n}\n' >> /etc/caddy/Caddyfile
systemctl reload caddy
printf '\n[web]\nbaseUrl = "https://anna.example.com"\ntrials = "https://*.anna.example.net"\n' | docker exec -i maintain sh -c 'cat >> /data/config/maintain/config.toml'
docker restart maintain
```

If `config.toml` already has a `[web]` table, add the two lines to it instead.

Each trial gets a random name, which answers only the browser that opened it from the person's page. It ends when they answer, press stop, or after 30 minutes.

Tried on one computer with Caddy, two made-up domains and certificates Caddy made itself.

## Updates

Debian's security updates install themselves. After a new kernel, `reboot`: the program and Caddy come back by themselves, and the person stays signed in.

For a new version of the program, first wait until it is not working (`"idle":true`), then take a [backup](#backup):

```sh
curl -sS -H "Authorization: Bearer $(docker exec maintain cat /data/state/web-token)" http://127.0.0.1:4680/api/idle
```

Send the new `maintain.tar.gz` as in step 2, then:

```sh
rm -rf /opt/maintain && mkdir /opt/maintain && tar xzf ~/maintain.tar.gz -C /opt/maintain && cd /opt/maintain
docker tag maintain maintain:previous
docker build --pull --no-cache -f Containerfile -t maintain .
docker rm -f maintain
docker run -d --init --name maintain --restart unless-stopped -p 127.0.0.1:4680:4680 -v maintain-data:/data --security-opt seccomp=seccomp.json --security-opt systempaths=unconfined --security-opt apparmor=unconfined --security-opt no-new-privileges --cap-drop ALL maintain
```

`--pull --no-cache` fetches the newest base image and packages. What is inside the container (Chromium, git) gets no security update any other way, so do this once a month even without a new version.

To go back, run `cd /opt/maintain && docker rm -f maintain`, then the last command with `maintain:previous` in place of the final `maintain`. If the new version changed the database, restore the backup too (going back was not tried). The versions of Claude Code and Codex are written in `Containerfile`: they move only when the program does.

## Backup

The backup holds everything, the person's key and sign-ins included: keep it as private as a password.

```sh
docker stop maintain
( umask 077; docker run --rm --entrypoint tar -v maintain-data:/data:ro maintain czf - -C /data . > /root/maintain-backup.tgz )
docker start maintain
```

Copy it off the server (on your computer: `scp root@SERVER:maintain-backup.tgz anna-backup.tgz`). To restore, on a server that has done steps 1 to 3, first put the file back (on your computer: `scp anna-backup.tgz root@SERVER:maintain-backup.tgz`), then:

```sh
cd /opt/maintain
docker rm -f maintain
docker volume rm maintain-data
docker run --rm -i --entrypoint tar -v maintain-data:/data maintain xzf - -C /data < /root/maintain-backup.tgz
```

then the `docker run -d` line of step 2.

## Removal

Give the person their data first. It holds the history, the settings and the pictures of their apps, but no sign-in and no copy of their code:

```sh
curl -fsS -H "Authorization: Bearer $(docker exec maintain cat /data/state/web-token)" http://127.0.0.1:4680/api/export -o maintain-export.tar.gz
```

It is written on the server, which you are about to delete. Copy it off and check it, on your computer:

```sh
scp root@SERVER:maintain-export.tar.gz anna-export.tar.gz
tar tzf anna-export.tar.gz
```

The second command must list `maintain.db`. Send the person that file.

Then erase. These two commands cannot be undone:

```sh
docker rm -f maintain
docker volume rm maintain-data
```

Then delete the server at the provider, the DNS name, and your backups. Ask the person to delete the key they made, or to end the sign-in in the settings of Claude or ChatGPT, and to uninstall the App under `github.com/settings/installations`. Whoever made the App then deletes it under `github.com/settings/apps`.

## Not tried

- A rented server: OVHcloud, Hetzner or any other. Everything ran in a virtual machine on one computer.
- A real domain and certificate, and the provider's firewall.
- Step 6 on a server: the second domain, its DNS key and its certificate.
- A real AI key or sign-in, and a real App on GitHub: the page was tried from end to end with stand-ins that answer as theirs do.
- Weeks of running, and whether 4 GB is enough to build a large app.
- An Arm server.
