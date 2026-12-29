# Nova

<p align="center">
  <img src="docs/media/hero.png" width="248" alt="Nova's sphere: a globe of the night sky, with real stars and the Milky Way, turning slowly.">
</p>

<p align="center"><b>You talk to Nova. Experts do the work. Each change reaches you as a pull request with its proof.</b></p>

Nova is an AI agent harness for your Mac. It runs Claude Code. You plan the work with Nova in a chat, and it hands the work over as objectives. Each objective you start goes to an expert of its own, in its own git worktree. Plain code runs the checks again, a critic reads the change and runs the app, and the pull request opens with proof of each point. Merges and deploys stay yours.

## See it work

<img src="docs/media/demo.png" alt="The dashboard, from a chat line to a pull request. A person asks Nova for a CSV export on a project called Hawthorn. Nova proposes an objective, and the person presses Start. An expert works on the board, its checks run, a critic reads the change, and pull request 41 opens with 3 of 3 points proved and a Merge button.">

*Every screen in these images uses invented data, and no model ran. A script writes the rows through Nova's own code, and the pages are Nova's real pages. [tools/readme-media](tools/readme-media/make.mjs) makes them again.*

The small orb beside the sphere is Nubla, a secretary who answers first in the chat. "Talk to Nova" brings Nova in.

| | |
| --- | --- |
| <img src="docs/media/board.png" alt="The board: one card per task, in columns for working, in review and done today, across three invented projects."> | <img src="docs/media/thread.png" alt="A task's thread: its proof, with what to check, each done-when point with its evidence, the critic's read and what its run of the app showed."> |
| **The board.** One card per task. | **A thread.** The proof of one change. |
| <img src="docs/media/pull-requests.png" alt="The pull requests page: open pull requests per project, with their checks, conflicts and a Merge button."> | <img src="docs/media/accounts.png" alt="Settings, Projects and accounts: one account on an API key with what it spent, and one on its own claude login."> |
| **Pull requests.** Checks and conflicts per project. | **Accounts.** An API key, or your own login. |

## How a task runs

<img src="docs/media/how-a-task-runs.svg" alt="Seven steps from left to right. You say what you want in a chat line. Nova plans with you, and the work waits for your Start. An expert works in its own worktree, tests first. Plain code runs the checks again. A critic reads the diff and runs the app in a copy. A pull request opens with proof of each done-when point. The merge is yours, and no agent ever merges. A failed check or a critic's finding goes back to the expert.">

Every change goes through these same steps. You can stop any task, and you can talk to its expert in its thread. With one switch per project, auto mode lets plain code merge Nova's own pull requests once a strict gate passes. It is off by default, and no agent can turn it on.

[docs/how-it-works.md](docs/how-it-works.md) has the whole story.

## Quick start

Nova runs on macOS with Node 24 or later. Linux and Windows aren't tested. You also need the GitHub CLI (`gh`), signed in.

```bash
git clone https://github.com/ZiGudist/nova.git
cd nova
npm ci
mkdir -p ~/.nova && cp -n nova.config.example.json ~/.nova/nova.config.json   # then edit it
./bin/nova start          # leave it running; the dashboard is on http://127.0.0.1:4747
./bin/nova open           # in another terminal, in this folder: a link that works once
```

The example starts as it is. Edit it for your name, your accounts and your project. Settings changes them later. Then say what you want in the chat: "On my-app, add a health check." Nova proposes an objective, and nothing starts until you press Start.

More: [the Mac app](docs/mac-app.md), [your phone](docs/phone.md) and [updating Nova](docs/updating.md).

## Login and cost

Nova runs Claude Code, and each person brings their own key or login. Nova is not affiliated with Anthropic.

1. **An Anthropic API key.** In Settings → Projects & accounts, set an account to "An API key" and save your key there. You get one from the [Claude Console](https://platform.claude.com/). On a key you don't need Claude Code installed.
2. **Your own `claude` login.** Install Claude Code, run `claude` in your own terminal app, outside Nova, and sign in there. Nova offers no Claude sign-in and handles no login token.

Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance) says which login fits which use.

**Each run costs money or usage.** It spends money on your API key, or usage on your Claude plan. Automations start paused, so nothing runs in the background until you resume it in Settings → Automations.

## Safety

Experts run with no OS sandbox and can reach whatever your user can reach, your keys and logins included. Nova's hard stops catch a mistake, not a planted instruction or a determined script, so run repositories you don't trust as a separate user or on a separate machine.

[docs/security.md](docs/security.md) says what holds and what doesn't.

## Contributing

Help is welcome: [CONTRIBUTING.md](CONTRIBUTING.md) says how to run the tests, how a pull request lands and where help is wanted. Report a security problem privately, as [SECURITY.md](SECURITY.md) says.

## License

Copyright © 2026 Ziad Ahmed. Nova is free software under the MIT License: see [LICENSE](LICENSE). It runs on Anthropic's Claude Agent SDK, which this license doesn't cover: its use is subject to Anthropic's terms.
