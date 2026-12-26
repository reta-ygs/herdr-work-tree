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
| `rex-json-render/` | the terminal renderer that draws the board |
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

## Limits of what hct may do

- Never answer a permission prompt or a question of an agent, and never pass an option that skips permission prompts.
- Never write to GitHub.
- End sessions only through `hct swap`, `hct close` and the confirmation screen of `hct view`.
- When something cannot be checked, show that. Do not treat it as empty, finished or allowed.
- Only use the configured personal agent order for new `hct run` seats with verified personal Git remotes. Never infer ownership from board links or pass a handover to an agent forbidden at its source.
- Keep `agy` opt-in and personal only. Never guess its conversation ID. Check supervisor support before stopping a running agent.
- Keep memory refusal records optional and limited to time and reason. Turning off the total seat limit must leave working and memory limits intact.
- `hct check` moves a wait only to "ready to resume". It types only for waits with `--resume`, once, and does not repeat when the result is unknown.
- `hct check` makes a lost seat again only for a wait with `--resume` that it ended, and only with the conversation that registered the wait.
- Put no text from elsewhere into the system prompt of a seat. `duties.mjs` holds the fixed text.
- Do not tell agents where `control/` is or what it holds.
- Encode every SurrealQL value with `surql` in `src/surreal.mjs`, and change the state of a wait only with a conditional update.
- The log of the timer has no wait IDs, repository names or titles.

## Pull requests and releases

- Change `main` only through a pull request with green CI.
- CI has read-only permissions and no secrets. Pin every action to a full commit SHA with its version in a comment.
- Releases are tags `v*`. Never move or delete one.
