# Security

## Report a problem

Report it privately through GitHub's [private vulnerability reporting](https://github.com/ZiGudist/nova/security/advisories/new), never in a public issue. Say what you found and how to make it happen, and leave out any real key or login.

## What Nova guards, and what it doesn't

Experts run with no OS sandbox and can reach whatever your user can reach, your keys and logins included. Nova's hard stops catch a mistake, not a planted instruction or a determined script, so run repositories you don't trust as a separate user or on a separate machine. The critic and the lead run with no OS sandbox too.

What Nova does guard:

- **Nothing starts without you.** Work starts only on your Start, your "go" or your go-ahead in the chat, unless you turn on the countdown or resume an automation.
- **No agent merges or pushes.** Plain code pushes the checked commit, and merging stays yours, apart from a project where you turned on auto mode.
- **Your word is checked in code.** A go-ahead, or a rule about how you work, counts only on your own message, word for word, so text in a file, a page or an issue can't give it.
- **The dashboard is local.** It listens on 127.0.0.1 behind a token. A phone reaches it only over your own tailnet, and only if you turn that on.
- **The checks have a wall.** The checks and installs Nova runs, and the newsletter's scout, run in an OS sandbox that can't read your logins, keys or `.env` files.
- **Your API key isn't handed on.** It goes only to the `claude` program it pays for, and that program's shells and hooks don't inherit it. A script an expert runs can still read what your user can read.

[docs/security.md](docs/security.md) has the detail, with its known limits.
