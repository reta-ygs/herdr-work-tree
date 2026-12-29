{ nix-packages, agent-wait-graph }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.hct;
  reserved = lib.intersectLists (lib.importJSON ../src/categories.json) (
    lib.attrNames cfg.settings.approvalLabels
  );
  size = lib.types.strMatching "[1-9][0-9]*[KMGT]";
  coordinatorName = lib.types.addCheck (lib.types.strMatching "[a-z0-9][a-z0-9._-]{0,31}") (
    value: builtins.match "t[0-9][0-9a-z]*" value == null
  );
  defaultAgents = [
    "claude"
    "codex"
    "pi"
  ];
  text =
    description:
    lib.mkOption {
      type = lib.types.nonEmptyStr;
      inherit description;
    };
  upstream = nix-packages.packages.${pkgs.stdenv.hostPlatform.system};
  surrealdb = cfg.store.package;
  storeClient = pkgs.callPackage ./agent-wait-graph-surreal.nix { inherit surrealdb; };
  storeStart = pkgs.callPackage ./surrealdb-start.nix {
    inherit surrealdb;
    schema = "${agent-wait-graph}/examples/stores/surrealdb/schema.surql";
  };
  hct = pkgs.callPackage ./hct.nix {
    herdr-core = cfg.herdrCorePackage;
    inherit (cfg) configPath;
    agent-wait-graph-surreal = storeClient;
    rex-json-render = pkgs.callPackage ./rex-json-render.nix { };
    owner = config.home.username;
  };
in
{
  options.programs.hct = {
    enable = lib.mkEnableOption "hct, its skill, the slice of its seats and its timer";
    settings = {
      coordinatorName = lib.mkOption {
        type = coordinatorName;
        default = "coord";
        description = "herdr-core terminal name for the coordinator seat (`coord`). Must be 1-32 characters of `a-z`, `0-9`, `-`, `_`, `.`, starting with a letter or digit, and not shaped like a terminal ID such as `t7`. Applied when creating or restoring the coordinator terminal; internal slug and state stay `coord`.";
      };
      memoryMax = lib.mkOption {
        type = size;
        default = "8G";
        description = "MemoryMax of the slice that holds the agents of all seats.";
      };
      memorySwapMax = lib.mkOption {
        type = size;
        default = "2G";
        description = "MemorySwapMax of the slice that holds the agents of all seats.";
      };
      minAvailable = lib.mkOption {
        type = size;
        default = "4G";
        description = "Available memory below which hct starts no agent.";
      };
      maxWorking = lib.mkOption {
        type = lib.types.ints.positive;
        default = 4;
        description = "Working agents at which hct starts no other agent.";
      };
      limitAgents = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Enforce maxAgents in addition to the working and memory limits.";
      };
      recordMemoryRefusals = lib.mkEnableOption "recording the time and reason of starts refused for lack of memory";
      autoCloseCompletedChildren = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Release idle processes of newly created hct-managed child seats after explicit completion and result collection, keeping history and handoff for explicit restore.";
      };
      autoCloseIdleSeconds = lib.mkOption {
        type = lib.types.ints.positive;
        default = 300;
        description = "Minimum continuous idle seconds before an eligible completed child seat can be auto-released.";
      };
      maxAgents = lib.mkOption {
        type = lib.types.ints.positive;
        default = 8;
        description = "Agents in seats, working or not, at which hct starts no other agent.";
      };
      personalOwners = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "GitHub owners whose repositories are personal. Everything else is treated as a company repository.";
      };
      companyAgents = lib.mkOption {
        type = lib.types.listOf (lib.types.enum defaultAgents);
        default = defaultAgents;
        description = "Agents that may work in company repositories.";
      };
      personalAgents = lib.mkOption {
        type = lib.types.listOf (lib.types.enum (defaultAgents ++ [ "agy" ]));
        default = defaultAgents;
        description = "Agents that may work in personal repositories, in the order in which autoSelectPersonalAgent looks for them. `agy` is Antigravity CLI. It is allowed only if you add it here.";
      };
      autoSelectPersonalAgent = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Whether `hct run` without `--agent` starts the first installed agent of personalAgents in a personal repository.";
      };
      trustAgySeatWorkspace = lib.mkEnableOption "passing the seat's normalized working directory in `trustedWorkspaces` via `--settings` for that session only when starting `agy` in a child seat";
      approvalLabels = lib.mkOption {
        type = lib.types.attrsOf (
          lib.types.submodule {
            options = {
              label = text "Name of the herdr-core label.";
              value = text "Value of the label while the approval is pending.";
              name = text "What is approved, as shown on the board.";
              action = text "What the user does to approve, as a sentence.";
            };
          }
        );
        default = { };
        description = "Labels that mark a session as waiting for an approval of the user. The attribute name is the category in the JSON output and must not be a category of hct itself.";
      };
    };
    configPath = lib.mkOption {
      type = lib.types.strMatching "/.+";
      default = "${pkgs.writeText "hct-config.json" (builtins.toJSON cfg.settings)}";
      defaultText = lib.literalMD "a file in the Nix store made from `settings`";
      description = "Absolute path of the settings file that hct reads. A path given here has to be written separately, and hct starts no agent without it.";
    };
    herdrCorePackage = lib.mkOption {
      type = lib.types.package;
      default = upstream.herdr-core;
      defaultText = lib.literalMD "`herdr-core` of the `nix-packages` input";
      description = "Package with the `hc` that hct calls. It must match the herdr-core that is running.";
    };
    store = {
      enable = lib.mkEnableOption "the local SurrealDB that holds the waits, and its client" // {
        default = true;
      };
      package = lib.mkOption {
        type = lib.types.package;
        default = upstream.surrealdb;
        defaultText = lib.literalMD "`surrealdb` of the `nix-packages` input";
        description = "SurrealDB package for the local store and its client.";
      };
    };
  };

  config = lib.mkIf cfg.enable (
    lib.mkMerge [
      {
        assertions = [
          {
            assertion = reserved == [ ];
            message = "programs.hct.settings.approvalLabels: ${lib.concatStringsSep ", " reserved} is a category of hct itself. Use another name.";
          }
        ];
        home.packages = [ hct ];
        systemd.user = {
          slices.hct = {
            Unit = {
              Description = "Agents of the work tree seats";
              X-SwitchMethod = "keep-old";
            };
            Slice = {
              MemoryMax = cfg.settings.memoryMax;
              MemorySwapMax = cfg.settings.memorySwapMax;
            };
          };
          services.hct-check = {
            Unit = {
              Description = "Check planned times and GitHub for finished work tree waits";
              After = [ "agent-wait-graph-surrealdb.service" ];
              X-SwitchMethod = "keep-old";
            };
            Service = {
              Type = "oneshot";
              ExecStart = "${lib.getExe hct} check --scheduled";
              WorkingDirectory = "%h";
              Environment = [
                "PATH=/run/wrappers/bin:%h/.nix-profile/bin:/etc/profiles/per-user/%u/bin:/run/current-system/sw/bin"
              ];
              TimeoutStartSec = 240;
              MemoryHigh = "384M";
              MemoryMax = "512M";
              TasksMax = 128;
              CPUWeight = 20;
              Nice = 10;
              NoNewPrivileges = true;
              UMask = "0077";
            };
          };
          timers.hct-check = {
            Unit.Description = "Check planned times and GitHub for finished work tree waits every two minutes";
            Timer = {
              OnActiveSec = "1min";
              OnUnitInactiveSec = "2min";
              AccuracySec = "15s";
            };
            Install.WantedBy = [ "timers.target" ];
          };
        };
        home.file = {
          ".agents/skills/work-tree".source = ../skills/work-tree;
          ".claude/skills/work-tree".source = ../skills/work-tree;
          ".gemini/config/skills/work-tree".source = ../skills/work-tree;
        };
      }
      (lib.mkIf cfg.store.enable {
        home.packages = [
          surrealdb
          storeClient
        ];
        systemd.user.services.agent-wait-graph-surrealdb = {
          Unit = {
            Description = "Local file-backed SurrealDB for agent-wait-graph";
            After = [ "default.target" ];
            StartLimitIntervalSec = 0;
            X-SwitchMethod = "keep-old";
            X-StopOnRemoval = false;
          };
          Service = {
            ExecStart = lib.getExe storeStart;
            WorkingDirectory = "%h";
            Restart = "on-failure";
            RestartSec = 5;
            KillMode = "process";
            OOMPolicy = "continue";
          };
          Install.WantedBy = [ "default.target" ];
        };
      })
    ]
  );
}
