# Working on herdr-work-tree

Rules for agents and people who change this repository.
`README.md` is for users, and `docs/manual.ja.md` is the manual.

## Everything here is public

- Never write names of customers, companies, private repositories, real issues, branches, hosts or people. This covers code, tests, documents, commit messages, branch names and pull requests.
- Use the invented names that are already here: `acme/shop`, `TSK-711`, `shop-api`, `alice`.
- Never commit credentials.
- `tests/public-text.sh` finds only general patterns, such as tokens and addresses. It cannot know a name. Read your diff before you push.

## Layout

| Path | Content |
| --- | --- |
| `src/` | hct: Node.js modules without dependencies, and `seat.c`, the supervisor of a seat |
| `hct-view/` | the Rust Ratatui terminal UI for `hct view` |
| `rex-json-render/` | standalone terminal renderer for json-render specs |
| `nix/` | packages, the Home Manager module and the test environment |
| `claude-plugin/` | the hook that repeats the role of a session |
| `skills/` | skills for agents, in English |
| `docs/manual.ja.md` | the manual, in Japanese |
| `tests/` | all tests |

## Test

```sh
nix flake check
bash tests/run-all.sh
```

- Add new files with `git add` first: Nix does not see untracked files.
- Tests import from `../src`. The live tests also run the package that Nix builds.
- Tests must never touch a running herdr-core, the database on `127.0.0.1:8789` or GitHub. `tests/hct-suite.sh` gives each group its own.
- The tests of seats need a systemd user session. When you change `seat.c`, `seats.mjs`, `slices.mjs`, `revive.mjs` or `up.mjs`, run the suite where one exists, and check that the output has no `SKIP`.
- The tests expect a system Git configuration (`/etc/gitconfig`) without filters. hct ignores `GIT_*` variables, and with a filter such as Git LFS it reports uncommitted changes as not certain.
- A new live test file must be added to the list in `tests/hct-suite.sh`.
- If a live test times out on a busy machine, run that file alone before you change it, for example `bash tests/run-all.sh seat-live` for `tests/hct-seat-live.test.mjs`. Do not raise limits to hide it.

## Style

- Write no code comments. Put reasons in the pull request.
- Screens and the manual are in Japanese, with a line break after every `。` (`<br>` in table cells). README, skills and this file are in English.
- When behaviour changes, change `hct --help`, the manual and the skill in the same pull request.
- Format Nix with `nix fmt`.
- Declare dependencies in `flake.nix` and `package.json`, so that Renovate can update them.

## Do not break running installations

Seats, waits and timers outlive an update. An old hct may read what a new one wrote, because a running seat keeps calling the build that started it.

- Keep the names of units, labels, environment variables and paths under `~/.local/state/hct`, `~/.cache/hct` and `~/.config/agent-wait-graph`.
- Read records that the previous version wrote, and ignore fields that you do not know.
- Do not restart seats, herdr-core or the database when the configuration is applied. Keep `X-SwitchMethod = "keep-old"`.
- Take users, owners, hosts and approval labels from the settings. The code must have no value of one installation.

## Rules inside hct

State and settings:

- herdr-core is the source for what runs, and agent-wait-graph for waits. hct keeps no copy of either and no daemon of its own. The exception is `control/` under `~/.local/state/hct/nodes/<slug>/`: launch, conversation IDs, and parent and link labels, because a seat cannot be made again without them. For what runs now, herdr-core wins.
- When settings cannot be read, do not fall back to defaults: refuse to start agents, show approvals as unknown and suggest no session for closing.
- A new category also goes into `src/categories.json`, so that no approval label can take its name.
- Agents for a repository come from `companyAgents` and `personalAgents`. An unknown owner counts as a company. A new agent stays out of the defaults until the user allows it.
- `agents.mjs` holds the fixed table of start commands. Never derive a command from a label, a status report or a template.
- The Codex rules in the README may allow only commands that read the board or record waits and questions, never one that starts or ends an agent or records an approval.

Seats:

- The supervisor `seat.c` starts the agent from `control/`, in a child slice of `hct.slice`. Do not replace an agent until its slice is known to be empty.
- Never swap an agent because of a usage limit without being asked. `hct up` without `--restore` starts only `coord`.
- Restoring for a wait uses the same checks as `hct up --restore`. Count the start before you make it, and keep the limit on starts. Do not restore a seat that was stopped, whose agent had ended before the restart, or whose conversation has changed.

Waits and links:

- `hct check` makes one pass and exits. Store times in UTC, handle them before GitHub and whatever GitHub answers, and never early.
- Keep the destination in `then.target` and its state at registration in `baseline`. Show a wait whose destination cannot be resolved; do not guess.
- A question to the user is a wait of the kind `question`. `hct answered` sends nothing to any session.
- Compute dependencies from waits and links each time and do not store them.
- The `link.*` labels are the source for links. `~/.cache/hct` holds only what can be fetched again. Query GitHub apart from drawing the screen.
- Print terminal links only for URLs that `hyperlinks.mjs` accepts, and do not guess a Linear workspace.
- Store no credentials or Slack text in waits, and no pull request text in the cache.

Closing:

- Suggest a session for closing only with proof that it finished (all pull requests ended, or a report) and when nothing is left. If something cannot be checked, name it instead. Never close because of the suggestion.
- `hct view` closes a seat through the same code as `hct close`. For another session it first writes the resume command to `~/.local/state/hct/ended.jsonl`. No command, agent or timer may end a session that is not a seat.
- Just before the end, check the terminal, conversation, state, remaining work, children and processes again. Stop on any difference, and do not repeat when the result is unknown. When a pull request is the proof, check it again on GitHub.
- Only a single `y` confirms: not Enter, a held key or pasted text.
- Offer no closing for `coord`, for an agent that works or waits for an answer, for a shell, or when it is unclear whether the session is a seat.
- Show processes by name or PID, never with arguments. For a seat, list all processes of its slice. If they cannot be read, say so.

## Limits of what hct may do

- Never answer a permission prompt or a question of an agent, and never pass an option that skips permission prompts.
- Never write to GitHub.
- End sessions only through `hct swap`, `hct close` and the confirmation screen of `hct view` (plus opt-in auto-release of newly created completed child seats when `autoCloseCompletedChildren` is enabled; never non-seats, never `--force`).
- When something cannot be checked, show that. Do not treat it as empty, finished or allowed.
- `hct check` moves a wait only to "ready to resume". It types only for waits with `--resume`, once, and does not repeat when the result is unknown.
- `hct check` makes a lost seat again only for a wait with `--resume` that it ended, and only with the conversation that registered the wait.
- When `autoCloseCompletedChildren` is enabled (default off), `hct check` may also release idle processes of newly created hct-managed child seats through the same guarded path as `hct close --auto`, preserving history and handoff for explicit restore and never auto-restarting them.
- Put no text from elsewhere into the system prompt of a seat. `duties.mjs` holds the fixed text.
- Do not tell agents where `control/` is or what it holds.
- Encode every SurrealQL value with `surql` in `src/surreal.mjs`, and change the state of a wait only with a conditional update.
- The log of the timer has no wait IDs, repository names or titles.

## Pull requests and releases

- Change `main` only through a pull request with green CI.
- CI has read-only permissions and no secrets. Pin every action to a full commit SHA with its version in a comment.
- Releases are tags `v*`. Never move or delete one.
