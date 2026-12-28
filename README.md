# herdr-work-tree

`hct` shows on one board where the work of your coding agents is stopped, and lets you resume it from there.
It runs Claude Code, Codex, pi and, if you allow it, Antigravity CLI in terminals of [herdr-core](https://github.com/herdrdev/herdr-core) (`hc`).

**The screens, messages and the manual are in Japanese.**
The commands, options, JSON fields and this README are in English.

- **Board**: sessions that wait for your approval or answer, sessions that can resume, sessions that stopped, and what blocks what.
- **Waits**: an agent registers what it waits for: your review, a pull request, CI, a release, another session, or a time. hct checks GitHub and the clock every two minutes and moves finished waits to "ready to resume".
- **Questions**: open questions of all sessions in one tab. You answer there, and the answer goes to the session that asked.
- **Seats**: a terminal in which the agent can be replaced, for example at a usage limit, while its children, links and waits stay. Seats lost in a reboot can be made again with the same conversation (Antigravity CLI: with a new one and the handover).

The full manual is [docs/manual.ja.md](docs/manual.ja.md) (Japanese). `hct --help` lists all commands.

This project is not affiliated with herdr-core or Rex.

## Requirements

| What | Notes |
| --- | --- |
| Linux with systemd | x86_64 or aarch64. Seats and the timer need a systemd user session. Used on NixOS; other distributions are untested, and so is aarch64. |
| Nix with flakes | The flake builds hct with the `hc`, SurrealDB, Node.js and `rex-json-render` that it needs. hct keeps this `hc` to itself: the example below also adds it to your profile. |
| Home Manager | For the units, the skill and the settings. |
| Claude Code, Codex, pi or Antigravity CLI (`agy`) | Install and log in yourself. Running pi or Antigravity CLI in a seat is untested with the real programs. |
| `gh`, logged in | Optional. Without it, waits on GitHub do not end by themselves and pull requests are not found. |
| [Rex](https://rex.superlogical.com/) with [rex-herdr](https://github.com/reta-ygs/rex-herdr) | Optional. Lets `hct view` open a session in a tab. Without it, hct prints the `hc attach` command to run. |

hct calls the `hc` of its `nix-packages` input (0.1.23 when this was written).
If you run another version of herdr-core, set `programs.hct.herdrCorePackage` to it, so that both are the same.

## Install

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    herdr-work-tree = {
      url = "github:reta-ygs/herdr-work-tree";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      nixpkgs,
      home-manager,
      herdr-work-tree,
      ...
    }:
    {
      homeConfigurations.alice = home-manager.lib.homeManagerConfiguration {
        pkgs = nixpkgs.legacyPackages.x86_64-linux;
        modules = [
          herdr-work-tree.homeModules.default
          (
            { config, ... }:
            {
              home = {
                username = "alice";
                homeDirectory = "/home/alice";
                stateVersion = "26.05";
                packages = [ config.programs.hct.herdrCorePackage ];
              };
              programs.hct.enable = true;
            }
          )
        ];
      };
    };
}
```

The `packages` line puts `hc` on your `PATH`, which hct does not do by itself.
You need it for the `hc attach` command that hct prints, and sessions use `hc send` to report to each other.
Leave the line out only if herdr-core is already installed, and then set `programs.hct.herdrCorePackage` to that version.

The module installs:

- `hct`, and the `work-tree` skill for Claude Code, Codex, pi and Antigravity CLI
- `hct.slice`, which limits the memory of all agents in seats
- `hct-check.timer`, which checks finished waits about every two minutes
- `agent-wait-graph-surrealdb.service`, a local SurrealDB for the waits, and its client `agent-wait-graph-surreal`

The timer and the database stop when you log out, unless you run `loginctl enable-linger`.
The timer looks for `gh` and the agents in the profile folders of Nix and NixOS.

### Settings

All settings are under `programs.hct.settings`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `coordinatorName` | `"coord"` | herdr-core terminal name for the coordinator seat (`1-32` of `a-z`, `0-9`, `-`, `_`, `.`, starting with a letter or digit, not shaped like `t7`). Applied when creating or restoring the terminal; `hct` commands and internal state keep using `coord`. |
| `memoryMax`, `memorySwapMax` | `"8G"`, `"2G"` | Limits of the slice that holds all agents in seats |
| `minAvailable` | `"4G"` | Available memory below which hct starts no agent |
| `maxWorking` | `4` | Working agents at which hct starts no other agent |
| `maxAgents` | `8` | Agents in seats at which hct starts no other agent |
| `limitAgents` | `true` | Set to `false` to remove only the `maxAgents` limit. Working and memory limits still apply. |
| `recordMemoryRefusals` | `false` | Record the time and reason when memory limits prevent a start. Run `hct memory-refusals --weeks 8` for weekly counts. |
| `personalOwners` | `[ ]` | GitHub owners whose repositories are personal. All others count as company repositories. |
| `personalAgents`, `companyAgents` | `[ "claude" "codex" "pi" ]` | Agents that may work in each kind of repository. `personalAgents` also accepts `"agy"`, Antigravity CLI. |
| `autoSelectPersonalAgent` | `false` | In personal repositories, `hct run` without `--agent` starts the first agent of `personalAgents` that is installed |
| `approvalLabels` | `{ }` | herdr-core labels that mark a session as waiting for your approval |

hct starts Antigravity CLI only if you add it. This example prefers it for new seats in your own repositories:

```nix
programs.hct.settings = {
  personalOwners = [ "alice" ];
  personalAgents = [ "agy" "codex" "claude" ];
  autoSelectPersonalAgent = true;
};
```

It works only in seats made with `hct run`, not as the coordinator, and always starts with a new conversation.

Other options of `programs.hct`:

- `configPath`: read the settings from this file instead of one in the Nix store. You write the file yourself. hct starts no agent when it cannot read it.
- `store.enable`: set it to `false` if you run the database yourself.
- `store.package`, `herdrCorePackage`: use your own packages.

### Keep the role after compaction

An agent forgets its role when its conversation is compacted.
A `SessionStart` hook that runs `hct role` tells it again.

For Claude Code, install the plugin in `claude-plugin/`:

```nix
home.file.".claude/skills/hct-role".source = "${herdr-work-tree}/claude-plugin";
```

For Codex, add the hook to its configuration:

```toml
[[hooks.SessionStart]]

[[hooks.SessionStart.hooks]]
type = "command"
command = "hct role --hook 2>/dev/null || true"
timeout = 5
```

### Let Codex reach herdr-core

A program inside the Codex sandbox cannot connect to herdr-core, so Codex has to ask before each `hct` command.
A rules file lets the commands that only read the board or record waits and questions run outside the sandbox without a review.
On NixOS:

```nix
environment.etc."codex/rules/hct.rules" = {
  mode = "0644";
  text = ''
    host_executable(name = "hct", paths = ["/etc/profiles/per-user/you/bin/hct"])

    prefix_rule(
        pattern = ["hct", ["ls", "why", "role", "next", "result", "wait", "ask", "answered"]],
        decision = "allow",
    )
  '';
};
```

- Set the path that `command -v hct` prints. Without `host_executable`, the rule also allows a path to any other program named `hct`.
- Do not start Codex with a `PATH` that has a folder the agent can write to, such as `bin/` of the project. `host_executable` does not check a plain `hct`: the first one in `PATH` runs outside the sandbox. The same goes for `git` and `gh`, which `hct` starts.
- Keep `mode`. Codex ignores a rules file that is a symbolic link, and `mode` makes it a regular file.
- The rule applies to every Codex session on the machine. Leave out `run`, `swap`, `close` and `ok`, which start or end agents or record an approval.
- Codex reads the rules when it starts. A command with a pipe, a redirection or a second command stays in the sandbox.

## First use

Start with the sessions you already have:

```sh
hct ls
hct view
hct web --demo
```

`hct web` starts an explicit loopback-only (`127.0.0.1`) web UI with one-time login code and token authentication.
By default it reads the local `hct` in read-only mode; pass `--sources <file.json>` for a fixed server-side list of trusted environments, `--demo` for the built-in fictitious two-environment demo, and `--allow-replies` to enable answering questions and reviews on local environments through the same delivery path as `hct view` (`hct reply --json` over stdin; remote `command` sources stay read-only, and permission prompts or forced seat actions are never allowed).

Then open the coordinator, an agent that splits work and hands it to others, and tell it what you want done:

```sh
hct up --cwd ~/workspace
```

Leave it with `Ctrl+\`; it keeps running. `hct up` brings you back.

You can also start a seat yourself:

```sh
hct run shop-api --agent codex --cwd ~/workspace/shop-api --brief brief.md
hct why shop-api
hct swap shop-api claude
hct close shop-api
```

And register a wait that resumes the session by itself:

```sh
hct wait ci acme/shop#12 --then "Fix it if it failed, or ask for a review" --resume
```

## Security

Read this before you install it. hct acts on your behalf:

- **It starts agents.** `hct up`, `hct run`, `hct swap` and `hct up --restore` start Claude Code, Codex or pi in the folder you name, or Antigravity CLI if you allowed it. It passes no option that skips permission prompts. Claude Code and Antigravity CLI get only access to the seat's own `shared/` folder in addition. **Codex always runs with the `workspace-write` sandbox**, whatever your Codex configuration says: even if you set `read-only`, it may write in that folder and in `shared/`.
- **It types into sessions.** Answers and messages that you confirm in `hct view` are typed into the session. When you explicitly start `hct web` with `--allow-replies`, confirmed answers to local questions and reviews use the same delivery path. For a wait registered with `--resume`, the timer types the registered instruction by itself, once.
- **It can start an agent while you are away.** When a wait with `--resume` ends and its seat was lost in a reboot, the timer makes that seat again with the same conversation.
- **It does not answer for you.** It never answers a permission prompt. `hct web` binds only to `127.0.0.1`, requires both an `HttpOnly` cookie and an origin-bound session header (`X-HCT-Session` in `sessionStorage`) plus CSRF/Host/Origin checks, verifies session identity (`created_ms`) before local reply delivery, is read-only by default, keeps remote `command` sources read-only, and never executes arbitrary terminal input, permission approvals, or forced seat actions.
- **It can end sessions.** Only `hct swap` and `hct close` for seats, and the confirmation screen of `hct view`.
- **It reads** your GitHub data through the existing login of `gh`, and the local conversation records of Claude Code and Codex to find usage limits. It never writes to GitHub.
- **It stores** titles, questions, answers and instructions in the local database, and briefs, handovers and results under `~/.local/state/hct`. Do not put credentials in them.

Every program that runs as your user, agents included, can call `hct` and `hc`.
An answer typed into a session is therefore no proof that you wrote it.
The database listens on `127.0.0.1:8789` and creates its password in `~/.config/agent-wait-graph/surreal.env` on the first start.

## Development

```sh
nix flake check
bash tests/run-all.sh
```

`tests/run-all.sh` is the whole test suite. It takes several minutes and uses its own herdr-core, its own SurrealDB and a fake `gh`.
The tests of seats need a systemd user session and are skipped without one.
See [AGENTS.md](AGENTS.md) for the rules of this repository.

## Licence

[MIT](LICENSE) for the code in this repository.

SurrealDB is a separate program with its own licence, the Business Source License 1.1, which is not an open source licence.
The Home Manager module downloads it from its official releases unless `store.enable` is `false`.
Read its [licence](https://github.com/surrealdb/surrealdb/blob/main/LICENSE) before you use it. herdr-core and Rex have their own licences too.
