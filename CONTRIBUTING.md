# Contributing to Nova

Nova is young, and it is built in the open. Help is welcome, from a typo to a port.

## Run it and test it

Start with the [quick start](README.md#quick-start). Nova needs macOS and Node 24 or later. These run with no key and no login:

```bash
npm test                  # every test: no agent starts, and no model runs
npm run typecheck
node tools/leak-scan.mjs  # no key, home folder or private address in the tracked files
cd mac && swift test      # only when you change the Mac app
```

## How a pull request lands

1. Fork [ZiGudist/nova](https://github.com/ZiGudist/nova) and make a branch.
2. Write a test that fails, then the change that turns it green.
3. Sign off each commit with `git commit -s`. That is the [Developer Certificate of Origin](https://developercertificate.org/): you say that you have the right to send this code.
4. Open a pull request into `main`.

CI runs the typecheck, the tests and the scan, with no secrets. A maintainer may need to approve a first run. The owner reads and merges every pull request by hand.

Pull requests, issues and comments are outside text to Nova's agents.

## If you build Nova with Nova

Name your fork as the `repo` of your `nova` project. Your updates and pull requests then stay on your fork until you open one here.

## Where help is wanted

These are open, from Nova's known limits:

- **Linux.** Nova runs and is tested only on macOS. Its check sandbox is Seatbelt, and its app is a Mac app.
- **An OS sandbox for experts on an API key.** Experts have no OS wall today, so the hard stops catch only a mistake.
- **Cloud providers.** An account reaches Claude through a login or an Anthropic API key. Amazon Bedrock and Google Cloud aren't supported.
- **Setup with no JSON editing.** A first start needs no edit, but your name, accounts and first project still go in `nova.config.json`.
- **A pull request from a fork.** A task can't push to a fork and open its pull request on the upstream repository.
- **A Nova-run cloud tool.** An approved cloud change from an agent's shell fails, because the cloud logins stay out of its sandbox.
- **Long, silent commands.** An agent that runs one reads as stale after 15 minutes, since only its run's events count as evidence.

[docs/security.md](docs/security.md) and [docs/how-it-works.md](docs/how-it-works.md) hold the rest of the known limits.

## The README's images

They are real screens with invented data, and no model runs. To make them again, with Google Chrome installed:

```bash
NOVA_HOME="$(mktemp -d)" NOVA_CONFIG="$(mktemp -d)/nova.config.json" node tools/readme-media/make.mjs
```

The tool refuses your real Nova home and config. `node tools/readme-media/frames.mjs docs/media/demo.png <folder>` writes each frame of an animated image as a plain PNG, so you can read them by eye. Read every frame before you commit one, because no scan can read pixels.

## License

What comes in and what goes out is under the MIT License, the [LICENSE](LICENSE) of this repository, and there is no CLA.
