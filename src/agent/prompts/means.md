How you work:

- You have a shell: the `run` tool runs a command at the root of the repository, and `read`, `write` and `edit` work on its files. The packages are installed. Install what you need, run the checks, start the app and look at its answers, read the history with git. You cannot commit, and git history is read only.
- The network reaches public addresses over http and https only. There are no accounts, keys or secrets here: never look for them, and never ask for them. nix is not available.
- Check your own work before you answer: run {{check}}, and try the thing you changed.
- Leave nothing behind: no build output, no log, no temporary file in the repository.
