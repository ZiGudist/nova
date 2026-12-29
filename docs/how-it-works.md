# How Nova works

The long version. The [README](../README.md) has the short one. These parts have files of their own: [Security](security.md), [Updating Nova](updating.md), [The Mac app](mac-app.md) and [Your phone](phone.md).

An AI agent harness built on Claude Code. You talk to **Nova**, your chief of staff: it plans and designs the work with you, then hands it over as objectives. Each objective you start becomes one task, done by an **expert** of its own in its own worktree, on whichever of the project's accounts has the most room: a plan first when the change is big, tests first, then the change, then one report that proves each "done when" point. Every change then goes through the same fixed gates: integrate, verify (checks re-run by code), a critic that reads the change and runs the app, up to twice, and a pull request that opens with its proof. Nova sees the work through: it decides the design and code questions its experts ask, each decision a line in your chat, and gives a task more to do when you or it want more. Approvals, deploys, merges and pushes stay yours, apart from one switch per project: with its auto mode on, plain code merges Nova's own pull requests there once a strict gate passes. No agent ever merges or deploys.

## Run it

Nova runs on macOS with Node 24 or later, and needs the GitHub CLI (`gh`), signed in. An account reaches Claude with an Anthropic API key you save in Settings, or with your own Claude login, which needs Claude Code installed. Its settings live in `~/.nova/nova.config.json`: start from the example, then put in your name, your Claude accounts and your projects (Settings changes them later).

```bash
npm install
mkdir -p ~/.nova && cp -n nova.config.example.json ~/.nova/nova.config.json   # then edit it
./bin/nova start          # dashboard on http://127.0.0.1:4747
./bin/nova open           # opens it in your browser (Nova.app opens it by itself)
./bin/nova say "On my-app, …"
./bin/nova status
```

`owner` is what Nova and its agents call you (until you set it, "Owner"), and `timeZone` the clock your briefs and automations run on (this Mac's until you set it). Both are in Settings → General → You and apply as soon as you save.

How the dashboard's token is guarded, what an expert can reach and how the sandboxes hold are in [Security](security.md).

State lives in `~/.nova` (database, worktrees, mail, job boards), and so do the live config (`~/.nova/nova.config.json`), your model and effort choices for the roles (`~/.nova/roles.json`) and the code Nova runs (`~/.nova/releases`, see [Updating Nova](updating.md)). Set `NOVA_HOME` and `NOVA_CONFIG` to run a separate instance, as the dry run does. `./bin/nova start` runs the code of the folder you start it in, which is how you work on Nova itself; Nova.app runs Nova's own releases.

The control center (the dashboard) has a left rail for every section: Overview, Talk to Nova, Needs you, Jobs, Mail, Projects & accounts, Activity and Settings (keys 1–8). Settings covers your name and time zone, whether each account is signed in (you sign in with `claude` in your own terminal app, outside Nova, and Check sign-in reads it at once) and its usage, which accounts each project runs on, required checks and setup commands, the model and effort of each role, and Nova's general settings. Saves are validated by the same schema as `nova.config.json` and applied to the running Nova; the port and the Claude path need a restart.

An account reaches Claude in one of two ways, `accounts.<name>.auth` in the config. `login`, the default, is its own login to the unmodified `claude` program, done outside Nova. `apiKey` is your Anthropic API key, saved from Settings → Projects & accounts into `secrets.json` under `anthropic.<account>`, or with none saved, `ANTHROPIC_API_KEY` from the environment Nova started in. On a key, usage is billed to that key: Settings shows what Nova recorded spending there, with no limit bars, and a project that also has a login with room runs on the login first. The key goes only into the environment of the `claude` program it pays for, with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` so that its shells and hooks don't inherit it, and a login account never gets one, whatever Nova's own environment holds. A repository's own `.claude/settings.json` can't send a run on a key to another host or give the key to an `apiKeyHelper` or `proxyAuthHelper` command: each run on a key holds where its requests go, with Nova's base URL or Anthropic's, Nova's own proxy or none, and no other provider. That stops a mistake, such as a repository that commits its team's gateway, not a determined script: a repository's hooks run as your user. Claude.ai connectors (Linear among them), artifact reads and VM desks need a Claude login: on a key each says so in one line and starts nothing. The key stays on the Mac: a phone sees whether there is one, and can't save it, change an account's way to Claude or remove an API-key account, and removing such an account from the Mac removes its saved key. A free role's hard stops also refuse its file tools and shell naming Nova's `secrets.json` or searching a folder that holds it, and `ps` asking for a process's environment, where macOS shows the key in the `claude` program's own. Those catch a mistake, not a planted instruction: a free role has no OS wall, so a script it runs reads what your user can read, and more spellings of a line will always exist. Settings refuses a Claude login token (`sk-ant-oat…`) and a key for an account saved as a login.

Each project names its GitHub repository (`repo`, as owner/name) and its branch (`base`). Jobs start from that branch, push their branch to that repository and open their pull request there, against the same branch. Settings looks both up on GitHub through your `gh` sign-in (whether you can push, which branches exist) and checks that your checkout has a remote pointing at the repository, since jobs fetch and push through it; when none does, it shows the `git remote add` command to run. A project without `repo` uses its `remote` (default `origin`) as it is. Pushing to a fork while opening the pull request on the upstream repository isn't supported.

Nothing Nova proposes starts on its own. `give_objective` makes an objective that names the project, its repository and the branch the work starts from (the project's branch, unless you name another), after checking that the branch exists, and carries the design you and Nova agreed into the expert's brief. When your message tells Nova to go ahead, it starts at once: the tool takes your whole message from that turn, and plain code checks it is yours, word for word. Otherwise it waits in Needs you, and in the Mac app's menu and badge, until you press Start or say "go"; Don't start or "cancel" drops it. "stop 12" (or Nova's `stop_objective`, on your word) stops started work: its task is cancelled. Nova also pushes one of your own branches to GitHub when your message asks: only what is new, never forced, read from GitHub with `ls-remote` so nothing in your checkout moves, refused when GitHub has commits your checkout doesn't. Each Nova turn sees the chat lines it didn't write (pull request lines, your Start presses and quick commands) and the state your Tasks panel shows, so it never says nothing is running while work is starting. Settings → General can switch this to a countdown. Every job names the started objective it belongs to and keeps that objective's repository and branch: the job branch is cut from the latest of that branch, and its pull request goes back into it, whatever Settings says later.

### Watching Nova work

While Nova works on a message, the dashboard, the phone and the Mac app show each step as it starts, in plain words ("Reading src/policy.ts in my-app", "Checking job 3", "Giving objective #12's task more to do"), along with a short line from each thinking summary: Nova's runs ask the model for summarized thinking, with the model and effort its role card names. When the reply arrives, the steps fold into one line on it ("Worked 40 s · 6 steps") that opens to show them, and they stay with the reply in the chat history. The state the dashboard, the phone and the Mac app fetch carries the steps of the latest 20 replies only: an older reply carries how many steps it took, and its fold fetches them (`GET /api/chat/<id>/steps`, behind the same token as the state) the first time it opens. A turn that ends with nothing to say, or in an error, keeps no steps. Labels are built in `src/steps.ts` from each tool call's input only, never from what a tool returned or what a file holds: a `.env` file is named, never read out; a web address shows only its host; search patterns, subjects and thinking lines are cut short, and anything shaped like a key, a token, a `KEY=value` or `password: value` value, a secret set in code (`config["password"] = …`, `password: string = …`, `dbPassword := …`), a secret said in words ("the password is …", and in other languages: "Das Passwort ist …", "密码是…"), a password on a command line (`--password X`, `mysql -pX`, `sshpass -p X`, `curl -u user:X`, `sqlplus user/X@db`, `twine upload -p X`, `npm publish --otp N`, `--_authToken X`, `fly secrets set NAME X`), a secret-looking word right after a secret's name ("Password X works", "the token `X`", "password -> X"; "the password field" and "token bucket" stay), a `user:password@` or a URL's credentials and query string shows as `•••`. Full-width signs count as the signs they stand for (`PASSWORD＝…`), and so do look-alike signs, escaped and encoded ones (`password%3D…`, `password&#61;…`, `"password"`) and a name with an unseen character inside it; labels never carry characters nobody sees. Labels fail closed: nothing of a pattern, subject, path or thinking line is shown after its first `•••`, which is followed by "…" when anything came after it, so a value's tail can't show however it is shaped. A tool without a label of its own reads "Using <its name>", with nothing from its input. New steps reach the pages over the same live updates as everything else, at most four times a second, and a step never slows Nova down.

### Pull requests

The Pull requests view shows, for each project, the open pull requests from your GitHub account (Nova's use it too, and are marked), with their checks, conflicts, how far behind their branch they are and their reviews; other contributors' open pull requests into the same branch, with how many of our files they touch; and what merged or closed recently. Plain code reads it all from GitHub through `gh` every few minutes (`githubPollMinutes`).

No agent watches them: plain code does (`src/watch.ts`), each time it reads them. When one of Nova's own pull requests fails its checks, conflicts with its base or gets changes requested, it goes back to the expert that wrote it, through its objective's task, as GitHub's words and never yours: the words say what failed and how to read it with gh (the failing runs, the review). Only the owner's, a collaborator's or a review bot's request counts, on any repository: a stranger's sends nothing back. What the reviewer wrote goes with it, redacted, cut short and quoted as outside text, and the words name no command to read all comments. If that text can't be read, nothing goes yet, and the next look tries again. The fix continues on that pull request's own branch under the same objective, with no new card and no new pull request, pushing fast-forward only, and a line in the objective's thread says so. One pull request goes back three times at most; after that you hear it once and it is yours. One that can't go back, on a paused project or while GitHub can't say it is open, isn't counted and isn't tried again: you hear that once too, in the main chat, with the pull request and why. Work on one of your own pull requests needs an objective you start, and other contributors' pull requests are only read. Two running tasks that change the same files hear of each other, and before a pull request opens its task is tried together with the other finished tasks on the same files. The first look at a repository only notes the problems already there.

Staying current: every job merges the latest of its base into its branch before the checks (a conflict goes back to the expert). Nova updates its own open pull requests from their base when they fall behind and merge cleanly (`keepPullsCurrent`, on by default), only while they are still on the commit it checked. Your own get an Update button instead.

Merging happens on your say-so (or, with a project's auto mode on, once its gate passes: see Auto mode below): Merge on the panel, Merge on a ready-to-merge card in Needs you, or "merge <number>" to Nova, which never reaches the model. Nova's own code merges, after checking again that the pull request is open, not a draft and free of conflicts, and only at the commit you saw (`--match-head-commit`). Failed or still-running checks never block a merge: the Merge pop-up names each one, and the merge goes through only if every such check is one you confirmed there (in words: "merge <number> anyway"). It uses the project's merge method or the repository's default, and deletes the branch afterwards only if it is Nova's. Agents can never merge.

When a check fails the same way on several pull requests, merged ones included (three open ones, or two that merged anyway), the cause is outside any one change (an outside service out of quota, say), so Nova stops counting that check while it keeps failing with the same message, and no expert is sent back over it. The panel shows which checks aren't counted and why, with Count it again; a check counts again by itself once it passes. Only the owner's and their collaborators' pull requests count, on branches of the repository: two forks that fail the same way on purpose never hide a failed check of Nova's, and a fork's passing run counts nothing again.

### Auto mode

One switch per project, off by default (the project's `auto`; `src/auto.ts`). With a project's switch on, plain code merges Nova's own pull requests into that project's branch by itself once a strict gate passes. No agent merges, and what is not code work stays yours: deploys, releases, promotion to staging or production, spending, secrets, connectors, VM tasks and other people's pull requests.

Only you turn it on: Auto merge On on the project's card on the Projects page, after its warning (merges into that branch then happen without you, and CI on that branch may publish or deploy what merges), or "auto on <project>" typed to Nova. The phone has the same page and switch; "auto on" typed on the phone only points to it. Words said on a live call never turn it on, no agent tool sets it, and a settings save never does (a draft saved after "auto off" stays off, with a warning). A project with no required checks stays off; on Nova's own repository its full checks count, and every job there runs them while the switch is on. "auto off <project>", or "auto off" for every project, works from anywhere and cancels the merges that wait. Each change is one line in your chat and one event in Activity, and Nova's turns are told which projects have it on.

The gate is one pure function (`judgeAuto`) over Nova's own records and GitHub's structured fields, never over text: a title, comment, commit message, branch name, report or mail that says "merge this" or "auto on" changes nothing. A pull request merges by itself only when all of these hold, and any fact Nova can't read holds it:
1. The switch is on and the project is not paused, read again right before the merge.
2. A task of the objective opened it, from your GitHub account, on a branch of the repository itself (a teammate's branch named `nova/…` doesn't count).
3. The objective doesn't continue one of your own pull requests.
4. The objective is still started: your stop cancels its merge.
5. You started the objective (your Start, your "go", your go-ahead in the chat), or it continues one you started: `continues`, on the same project, through 10 objectives at most, each still started or merged. The countdown and Nova's checks on itself don't count.
6. It goes into the project's own branch.
7. It isn't a draft, you didn't say "not now" for this commit, and you didn't cancel its merge ("cancel merge N" or Cancel), which holds after later pushes too.
8. Its head is the commit the gates judged, or GitHub's own update of it.
9. Every required check passed on that commit: none skipped, none timed out, and at least one. A check only the expert chose doesn't count.
10. Every "done when" point is met.
11. The critic's newest read is of that commit and passed it. A change the critic sent back holds here, for you, until a newer read of its fix passes it, and a read that couldn't run the app holds too.
12. On GitHub, no counted check failed or still runs, no reviewer asked for changes, it merges cleanly and nothing blocks it. Never `--admin`.
13. No review bot finding marked critical or major is open, read right before the merge.
14. When the base moved after its checks, GitHub ran checks on the result: Nova's own repository runs none, so there it waits for you.
15. At least 5 minutes have passed since Nova's notice, so you can say "cancel merge N"; 20 when the project asks a review bot and it hasn't reviewed yet.
16. It changes no CI, deploy or infrastructure file (`.github/`, `deploy/`, `infra/`, `charts/`, `helm/`, `k8s/`, `terraform/`, `.coderabbit.yaml`, `scripts/promote.sh`, `scripts/ops.sh`, all at the root), no `Dockerfile*` or `docker-compose*`, nothing in a `migrations` or `alembic` folder, and no path with the word auth, oauth, oidc, login, sso, secret, password, billing, payment or stripe in it.
17. On Nova's own repository it changes no safety code (`PROTECTED`), and no evaluation holds Nova's merges.
18. It changes 2,000 lines and 40 files at most.
19. No collaborator's open pull request into the same branch changes the same files: theirs merges first. A stranger's holds nothing.
20. The branch is healthy: no counted check failed or runs on its tip. One red base holds every merge of the project, and you hear it once per base commit.

Beyond those 20, three more that Nova added: no dependency file changes, at any depth (`package.json`, the lockfiles, `requirements*.txt`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `Gemfile` and the like); the base changed none of its files since its checks (GitHub's compare), since nothing tested the two together; and a lead's slice merges only after each slice before it in the approved plan's merge order has merged. It also waits while a task of the objective is still at work, and doesn't merge when the last work on it failed, was cancelled or couldn't finish.

At most one pull request merges by itself per project at each read of GitHub. A hold that can clear keeps it waiting (checks running, a red base, a teammate's pull request on the same files, an open finding, the wait, a task at work, an earlier slice). You hear each hold once per pull request, commit and reason, with the commit, the checks, the critic's verdict and the "done when" tally. Any other hold cancels its merge, and the pull request waits for you, with its reason. Except during its notice's wait or while its checks run, a held one shows on your ready card, and you can always merge it yourself. New commits that no gate judged cancel its merge; a follow-up task's own publish on it makes a new one at its new judged commit. Its pull request's description says that it merges by itself, or why it waits for you, and the brief marks the merges auto mode made and lists what it holds.

Be plain about what this is: as everywhere for free experts, it stops mistakes, not a planted instruction or a determined script. Nova doesn't yet test the merged result itself; that is "Test what you merge" in `docs/trust-backlog.md`.

### Verified done

What Nova built so that work you don't watch still lands, measured against your own work:
- **Each point proved.** An expert's report accounts for each "done when" point: met, with the check or test that proves it, or not met, with why. A report that leaves a point out is refused in the same run, and a run that ends with no report is never "done".
- **A critic reads each change and runs the app in a throwaway copy of it** (`roles/critic.md`), after its checks pass and before its pull request opens: the ticket, the design, each point with what the expert claims, and the diff, never the expert's summary. Code sends the task back once, for a point claimed met that the critic finds a gap or a critical or major finding; a point the expert reports not met goes to you as it is. The critic then reads the fix a second time, with its first findings and the expert's answers to them, and runs the app again. That second read sends nothing back: what it still finds leads the pull request's Critic section, or, for a follow-up that pushes onto an open pull request (whose description it leaves as it is), the objective's thread. A read that passes ends it, so a task gets two reads at most. Its copy has its own database prefix and a Nova home of its own, and it is removed, with anything still running in it, when the read ends. A critic that can't run stops nothing, and an app it can't start (a port someone else holds, a missing service) is never held against the change. A practice run's critic has no shell and runs no app. A check of Nova's on itself that the critic sent back waits for your merge, whatever its second read said.
- **The pull request opens with its proof**: what to check, where to look first, each point with its evidence (marked when Nova re-ran that check), the critic's reads and what its app run showed, then the summary. The chat's line says how many points were met. The objective's thread opens with the same proof, and its stage track has a Critic stage.
- **A big change starts with a plan** (more than about 5 files or 400 lines, a new table, route or setting): its expert reports it as a question, Nova checks it against the design, and work that splits into slices becomes a pull request a slice.
- **The base's own health.** A required check a task fails is run once on the tip of its base; when the base fails it too, no one is sent back over it, the pull request marks it, and you hear once per base commit.
- **Review findings come back.** A review bot's comments marked Critical or Major (CodeRabbit's marks) on Nova's pull requests go back to the expert, each once. A review bot is a Bot by GitHub's own type: a login that holds a bot's name counts for nothing. A project's **review request** (Settings → Projects, off until set) is one comment Nova posts on each pull request it opens, such as `@coderabbitai review`.
- **What stops a run.** What an expert's run leaves running in its folders stops when the run ends, found by folder, never by name. A run that fails the same way 4 times hears to step back, and a long one hears how long it has worked. Each task's shell has `NOVA_DB_PREFIX` and `NOVA_PORT_BASE` of its own, and a long task keeps `.nova-tmp/progress.md`, which a fresh run starts from.
- **The north star.** Each day plain code counts, per project, how many of Nova's pull requests merged against yours from other branches over 30 days, and how its tasks were proved. The brief and Home show it.

### The lead, for big tickets

When you ask for one, a ticket goes to a lead instead of one expert: Nova proposes its objective with `lead: true` only when you ask, never by itself. The lead (`roles/coordinator.md`, run by `src/coordinator.ts`) changes no code. It measures the ticket in a worktree of its own at the base, then submits a plan of up to 6 slices: each with a key, a title, a brief that stands alone, its own "done when" points, the files it owns and the slices it depends on, and the order to merge them. The plan goes to Nova as a question. Nova approves exactly that text (`approve_plan`) or asks for changes, and a plan that changes what you asked goes to you first. Plain code starts no slice before that approval, after any edit, or from a text that changed since.

Each slice then runs as an ordinary expert's task on the same objective, with its own worktree, branch, gates and pull request, at most 4 at once, on the project's own accounts. A slice that depends on another starts only once that one's pull request has merged. Between results the lead parks: what happens to its workers (a job that ended, a pull request merged or closed) and Nova's decisions are stored as news first, and then wake it. It ends with a report once each slice has a pull request or was dropped, with why: the merge order, and the numbers measured after the change.

What you merge: each slice's pull request, one at a time, in the lead's merge order, as you merge any of Nova's. With the project's auto mode on, they merge by themselves in that order instead, each once it passes auto mode's gate. The objective's thread shows the Plan right after its design: its status, each slice with where it stands (not started, at work, pull request open, merged, closed, failed or dropped) and its pull request, a Merge on each one that is ready, and the merge order. Its board card has a line per slice with its pull request, and a ready-to-merge need for any of them. The phone shows the same (`src/lead-view.ts`). Your words in its thread go to the lead while it works: the composer's second button is To the lead.

### How Nova writes to you

Nova and Nubla write and speak to you in ASD-STE100 Simplified Technical English, as you asked, so you understand them at once (`src/ste.ts`).
- **Sentences:** short, at most 20 words for a step and 25 for a description. One idea in each, in the active voice and simple tenses.
- **Words:** simple, common ones with one meaning. The names of projects, files, commands, tickets and pull requests stay exactly as they are.
- **Where it applies:** the rules are in Nova's card (as `{{ste}}`) for every reply, brief, question and decision. On a live call, the voices speak the same way.
- **Plain code's lines** ("Started objective #46 on Hawthorn…") stay as they are.

**When work starts by itself.** With Start set to the countdown, Nova's own proposals (a brief's plan, something it noticed) start a few seconds after they appear, unless you cancel them.
- Your phone gets "Nova started work": what the work does, in Nova's own STE words, and how to stop it ("stop 46").
- It isn't pushed as a card to start, because it starts by itself.
- During quiet hours the notice waits in the chat, like other routine news.

### Nova improving itself

Every night at 06:00 your time, once you resume it (Settings → Automations, "Nova improving itself", with Pause and Run now; a new Nova starts its automations paused, because each run uses your Claude usage or spends on your API key), plain code reads what went wrong in Nova's work since its last look (`src/improve.ts`):
- work that failed or was cancelled, and objectives that ended without merging;
- work Nova's gates sent back to its expert, or whose report they refused;
- errors, failed updates, and calls the rules refused;
- how long Nova's turns and the tasks took, and what they cost. This is only information: slowness alone starts nothing.

When anything went wrong, Nova starts a check on itself: an objective on the `nova` project, titled "Nova's check on itself", with no Start and no card. One expert works it like any task:
- It finds the cause in Nova's records (read-only) and code.
- It fixes the costliest problem that is Nova's own, with a test that fails without the fix.
- It reports what else it found and why it left it.

Its rules:
- It never weakens a safety rule.
- It never undoes what you chose.
- It leaves other projects' problems alone.
- Every gate adds `npm run typecheck` and `npm test` to its checks, whatever its expert reports.

**On a night when nothing went wrong**, the check works on making Nova trustworthy instead:
- **Research, once a week.** It reads only the sources in `docs/research-sources.md`: Anthropic's documentation, engineering writing and changelogs, the official docs of the services Nova acts on, and measured research on coding agents. It checks each idea against Nova's code, and adds at most five items to the trust backlog, each citing its page and sentence. It lists what it read in `docs/research-log.md`, and changes nothing else.
- **The trust backlog** (`docs/trust-backlog.md`). This is what keeps Nova from being trusted with your professional work, worst first. The check takes the first open item that is Nova's own to decide, does it with a test, and ticks it off. Items marked **(owner decides)** or **(planned with the owner)** are skipped. You can reorder, add or remove items freely.

### Practice and evaluation

Nova earns your trust on work that already shipped (`src/practice.ts`), before you hand it live work.

**Practice** happens twice a week at most, on a quiet night, after the week's research. Nova picks a merged pull request from one of your projects: a person's change of a few files, with a description to work from, that it never practised before.
- An expert redoes it from the ticket's own words, on a copy at the commit that change started from, on the project's own accounts.
- It has no GitHub tool, and none of the tools that reach the project's other experts or its board.
- Its gates never merge the base in, since the base's later commits hold the answer. They never try it with other work, and never push or open anything.
- When its checks pass, a grader that runs nothing compares its change with what merged: **solved**, **partly** or **missed**, why, and the lesson for Nova.
- A miss through how Nova works is something its next check fixes.
- Practice runs never show on the board, in Nova's state, in the brief's list of work, or on your phone. Their results are in the brief.

**The weekly evaluation** ("Nova's evaluation" in Settings → Automations, paused until you resume it, then at 10:00, once every 7 days, or Run now) redoes a fixed set of past tickets, `evals/tasks.json`, one at a time, the same way. Its score is the mean of its grades, recorded against the release that ran it.
- **Lower than the last evaluation's:** Nova's fixes to itself stop merging by themselves and wait for your merge. You're told once which tickets got worse and which fixes merged in between.
- **Back at the score it fell from:** the hold lifts.

Each run works in a clone of its own (`~/.nova/practice/repos`) that holds history only up to the commit its change started from, so the answer is not one `git log` away; the grader reads what merged from your checkout. One honest limit is left: the practice expert is free, like any expert, so it could still read your checkout's files if it ignored its brief. Agents also vary from run to run, so trust the trend over several evaluations more than any one.

On a private repository, its pull request merges by itself once those passed on the commit Nova judged and it changes no safety code. Nova then updates itself, as after any merge into its main. When GitHub says Nova's own repository isn't private, this automation pauses itself once at its next run and tells you. Run now and Resume still work, and every pull request of this route then waits for your merge.

**Safety code** waits for your merge, and you're told why, once. That covers (`PROTECTED`):
- the rules and hard stops;
- everything that reads your word: Nova's tools, your typed commands and approvals, when work starts, what was said on a call;
- what changes things outside: GitHub, pushing and merging, Linear, connectors, the VMs, the browser;
- the gates, publishing and the updater;
- secrets, logins and tokens, and the redaction that keeps secrets off the pages;
- the settings, the records' schema, dependencies, the Mac app, Claude Code's own files, and this route.

On a private repository, the role cards' words, the pages, and the code that shows and keeps Nova's work (notes, tasks, the board) merge by themselves.

**Limits:**
- One check at a time.
- A week's checks may spend `improve.weeklyUsd` (default $400) in any 7 days. When it's spent, Nova starts none and tells you once.
- Two checks in a row that didn't land pause the route, and you're told once. Run now starts it again.
- A check that finds nothing of Nova's own to fix ends quietly.

Everything else is in each check's thread and in your brief.

### Connectors

Connectors lists Linear, Slack, Sentry, Gmail and the other services each Claude account connects, with where each is signed in, plus Nova's own AWS profile and OpenRouter key. You switch on the ones Nova may use, and Nova uses them itself, the way Claude Code does, with its `connector` tool. No agent is started: plain code holds a Claude Code session on an account where the service is connected, with no prompt and no model turn, and calls the connector's own tools through it (`src/mcpcall.ts`, as Linear's reads already worked). `tools` lists what a connector can do and `call` calls one tool. A read runs at once. A change (a message posted, an email sent, an issue created) runs only on your word in that turn: your message asks for it, or you answer Go ahead to Nova's one-line question. A tool the connector marks as able to delete or overwrite runs only on that Go ahead, and each change is a line in your chat and in Activity. A project's work uses only that project's accounts. GitHub stays Nova's `github` tool, whatever Connectors shows, so merging still goes through `merge_when_green`. Nova doesn't use AWS or OpenRouter itself: AWS is a CLI profile, and Nova has no shell. Its profile is kept and checked for a Nova-run cloud tool. OpenRouter's key went to errand agents, which are gone, so for now nothing uses it.

### The newsletter

The scout (`roles/scout.md`, `src/automations.ts`) writes your AI-engineering newsletter at 12:00 and 20:00 your time, once you resume it in Settings → Automations: up to ten cards on Claude Code tips, new skills, plugins and MCP servers, tools worth trying and agentic engineering, each with a summary, why it matters to you and its sources. It reads the web, and its shell runs nothing on this Mac. On the Newsletter page a new edition moves the last one's cards to Past editions, which you can search; **Read later** keeps a card past the next edition until you mark it read, and a story already covered isn't shown again. **Run now** asks for an edition outside the times, and Settings → Automations changes them.

Apply to Nova, which read cards and pasted text for ideas for Nova itself, is gone. Its rows stay in the database, and an objective made from one of its ideas still shows "from the newsletter", keeps its title as plain text, and, when it touches safety, starts only on Start or "go N".

### Many tasks at once: the board, threads and briefs

Every agent's live state is kept in `agent_state`, one row per address (Nova, a step, an automation), from what its runs show: a run starting (working, and since when), its latest line and tool call, each of its steps, signs of life while a long tool runs, and its end: done, failed, or needs-you when it stopped for an answer or for an approval still pending. The harness marks a step it leaves waiting on Nova the same way. Only labelled forms are kept, by the same labeller as Nova's steps (`src/steps.ts`): a tool call is its step's label ("Running a command", never the command), a line an agent said is its first sentence, and a report's or an error's line is redacted and ends at its first `•••`. The activity log behind Activity (`src/eventlog.ts`) keeps the same labelled forms: a tool call is its label, a call the rules blocked is its label and the reason, redacted, and a final answer, an error, a status line, a reason, a connector call, a title or a reported check's command is redacted and ends at its first `•••`, and a gh call through Nova's github tool reads only "ran a read" or "ran #N for <agent>" (the approval keeps the exact call); rows from before that are relabelled once at start-up. Full transcripts stay in Claude Code's own session files. Mail and board posts are not part of the event log and stay as they are. Each run keeps its steps (at most 300; a new run starts a fresh list), and they stay readable after it ends, a restart included. When two runs share an address, the newer one takes the row over and the older one's writes are dropped. Nothing claims to work without evidence: working with no sign of life for 15 minutes reads as stale, done for over 30 minutes as idle, and after a restart no row says working.

Each job keeps one line on what is happening now (`jobs.status_line`): the harness writes it in plain words at every phase change ("getting ready", "2 of 3 steps done", "checks running", "in review", "pull request open, waiting for your merge", "failed while preparing: …"), and the expert keeps it current at checkpoints with `set_status` (one line, at most 120 characters). Every line is in the activity log too. The line is stored as its activity-log row keeps it (`src/statusline.ts`), because the board, the tasks, the phone and the push that says a job failed all show it: what a step sets, and an error a failure's line quotes, are redacted and end at their first `•••`, while the harness's own plain words stay as they are. Lines from before that are relabelled once at start-up.

`/api/state` carries `board` (`src/board.ts`): one card per objective, newest first (open ones always, finished ones for three days), and one per request under way that isn't an objective (a VM task). A card has its title and your words, a status line, its latest line, its jobs with each step's live state, its pull request and checks, and whether anything is new since you last opened its thread. One function, `attention()`, decides its bucket: anything waiting on you wins (an approval, a question Nova put to you, a card to start, a pull request ready to merge, a drafted comment, a failure you haven't seen), then stopped, failed, working, in review (a pull request open), and done (merged, or finished). `agentStates` and `ways` are in `/api/state` too; each agent's state carries its run's latest five steps and how many it has, and `GET /api/agents/<address>/steps` (with the same token) gives one agent's whole list. Nova's live steps (`nova.live`) are its own row's.

Each objective is a thread (`src/thread.ts`): `GET /api/objectives/:id/thread` merges, in time order, the chat lines about it, the mail between Nova and the expert about it, the steps' reports, every status line, and the gates' posts on its jobs' boards (the latest 300). `POST /api/objectives/:id/say` puts your line in the chat and gives it to the objective's open task as your own word (mail of kind `ziad`, the code's name for you): its expert hears it now, or a follow-up task starts on the same objective, on its open pull request when there is one. Only started work takes a line; anything else goes through Nova, which sees your thread lines at its next turn. `POST /api/objectives/:id/seen` marks the thread read. When every pull request of an objective has merged or closed and none of its jobs is still running, the objective is `merged` or `closed`, and its card is done.

Briefs: at 09:00 and 21:00 in your time zone, once you resume them (an automation of kind `brief`, edited and paused like the others; each automation keeps the time zone it was made in), plain code gathers what happened since the last brief (jobs started, finished and failed, pull requests opened and merged, objectives that ended, Nova's own decisions, what waits on you, ranked, and each account's usage), and Nova writes the brief from it as its reply, in a turn of its own: what happened, what needs you, and the plan as proposed objectives, which wait for your "go", or, with Start on the countdown, start by themselves a few seconds later. Plain code tells the brief's turn which, from Settings, whatever the automation's prompt says, and that on the countdown none of the plan has your word: a design never counts your Start as agreeing to anything, and its expert asks before what is yours to decide, like spending money (`planStarts` in `src/automations.ts`). Its chat line has kind `brief`. While the brief is paused, as a new Nova's is, Focus holds nothing, since no brief is coming to tell it.

How you work: Nova notes your rules (with `remember`, on your own message in that turn, checked word for word) and the habits it saw at least twice in your choices (with the evidence), each a line in your chat ("Noted how you work: …"). The notes in force go into Nova's turns and into each expert's context (the global ones and its project's), with the project's latest lessons from its jobs' boards. You read, edit, switch off and delete them through `GET /api/ways`, `PUT /api/ways/:id` and `DELETE /api/ways/:id`; your rules go only on your word.

Preparing a job: the job worktree runs the project's setup once, and again only when its lockfiles or the setup commands change. Each step's worktree gets the job worktree's `node_modules` and `.venv` folders by APFS clone (`cp -cRP`, copy-on-write) when their lockfiles are the ones the job worktree was installed from, with the paths in command shims and venv scripts moved to the new place; otherwise, or when the copy fails, the setup runs as before. The copies run in the target's sandbox like the installs. A failed `git fetch` is tried again three times (after 2, 4 and 8 seconds) before a job fails to prepare.

### Keeping jobs short

Measured on the first 17 jobs, the time went into long chains of whole agent runs, so a job is shaped to need few of them:

- **Tests first.** An expert writes a failing test for each done-when point, then makes the change that turns it green. Each done-when point is something a test or a command can prove.
- **Checks inside the run.** An expert's "done" report goes through `reportCheck` before it's taken. It's refused while work is uncommitted, naming the files, or while the project's required checks or its own fail. The agent fixes the problem in the same run; after three refusals the report goes through, and the gates still follow.
- **Time limits.** Each role card has `maxMinutes`: about twice the slow end of what that role takes, and for the expert an 8-hour backstop for a run that is stuck. A run that hits it is told to hand in what it has.
- **A scratch folder.** Each writing agent has `.nova-tmp/` inside its worktree, ignored by git. When a temp file is refused elsewhere, the refusal points there. After 3 refusals in a row, or 20 in one run, the agent is told to stop and report "blocked", for Nova to decide.
- **Narrower re-reviews.** A second review checks what the first one asked for, and only what changed since.

Every run is recorded in `runs`: minutes, cost, tokens, turns and outcome. Settings → Roles & models shows each role's last 7 days beside its model and effort, so effort and models can be tuned on those numbers.

## How it is put together

| Piece | File | Uses a model? |
| --- | --- | --- |
| Rules hook: allow, ask you, or block every tool call | `src/policy.ts`, `src/shellwords.ts` | no |
| Agent runtime: any role, any account, rules, mail between steps | `src/runtime.ts` | runs agents |
| Experts' tasks, scheduler and gates (integrate, verify, publish) | `src/harness.ts`, `src/git.ts` | no |
| Auto mode: one switch per project, and the gate that lets plain code merge Nova's own pull requests | `src/auto.ts`, `src/pulls.ts`, `src/settings.ts` | no |
| What an expert starts with: the project's notes, its open work and lessons, how you work | `src/notes.ts` | no |
| Nova, its turns and briefs | `src/nova.ts`, `src/automations.ts` | yes |
| Agent tools (board, mail, tasks, status, notes on how you work) | `src/tools.ts` | no |
| GitHub for agents: gh run by Nova, writes you approve | `src/github.ts` | no |
| Live agent state and its read side | `src/runtime.ts`, `src/db.ts` | no |
| The lead for big tickets: its plan, Nova's approval of that exact text, its slices and their news | `src/coordinator.ts`, `roles/coordinator.md` | the lead |
| The board, attention and objective threads, with a lead's plan and slices | `src/board.ts`, `src/thread.ts`, `src/tasks.ts`, `src/lead-view.ts` | no |
| Nova's own update, its releases and rollback | `src/selfupdate.ts`, `src/releases.ts`, `web/app/update.js`, `mac/Sources/NovaReleases` | no |
| The newsletter: the scout's cards, editions, Read later | `src/automations.ts`, `web/app/news.js` | the scout |
| Mailbox, approvals, accounts, state | `src/mailbox.ts`, `src/approvals.ts`, `src/accounts.ts`, `src/db.ts` | no |
| Your name and time zone, as prompts and pages use them | `src/owner.ts` | no |
| Control center, settings and CLI | `web/index.html`, `src/server.ts`, `src/settings.ts`, `src/cli.ts` | no |
| Mac app: window, menu bar, notifications, supervisor | `mac/` | no |
| Role cards: instructions, tools, model, effort | `roles/*.md` | — |

## Tests

```bash
npm test                  # on this machine's time zone: a test that needs a zone sets its own
npm run typecheck
node tools/leak-scan.mjs  # what the tracked files hold of a person's data (--require-terms: with the live config's terms and ~/.nova/public-terms.txt)
cd mac && swift test      # the Mac app's side of releases and rollback
```
