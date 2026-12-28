{
  lib,
  pkgs,
  runCommand,
  jq,
  homeModule,
}:
let
  anything = lib.mkOption {
    type = lib.types.attrsOf lib.types.anything;
    default = { };
  };
  evaluate =
    settings:
    (lib.evalModules {
      specialArgs = { inherit pkgs; };
      modules = [
        homeModule
        {
          options = {
            assertions = lib.mkOption {
              type = lib.types.listOf lib.types.anything;
              default = [ ];
            };
            home = {
              username = lib.mkOption { type = lib.types.str; };
              packages = lib.mkOption {
                type = lib.types.listOf lib.types.package;
                default = [ ];
              };
              file = anything;
            };
            systemd.user = {
              services = anything;
              slices = anything;
              timers = anything;
            };
          };
          config.home.username = "alice";
        }
        settings
      ];
    }).config;
  summarize = config: {
    inherit (config.programs.hct) configPath settings;
    inherit (config.systemd.user) services slices timers;
    failed = map (entry: entry.message) (lib.filter (entry: !entry.assertion) config.assertions);
    packages = map lib.getName config.home.packages;
    skills = lib.mapAttrs (_: file: "${file.source}") config.home.file;
  };
  enabled = evaluate { programs.hct.enable = true; };
  external = evaluate {
    programs.hct = {
      enable = true;
      configPath = "/srv/hct.json";
      store.enable = false;
      settings.memoryMax = "10G";
      settings.coordinatorName = "shop-coord";
      settings.limitAgents = false;
      settings.recordMemoryRefusals = true;
      settings.autoCloseCompletedChildren = true;
      settings.autoCloseIdleSeconds = 120;
    };
  };
  hctOf = config: lib.findFirst (package: lib.getName package == "hct") null config.home.packages;
  approval = {
    label = "deploy.request";
    value = "pending";
    name = "Deploy";
    action = "Approve it.";
  };
  data = {
    disabled = summarize (evaluate { });
    enabled = summarize enabled;
    external = summarize external;
    approvals = summarize (evaluate {
      programs.hct = {
        enable = true;
        settings.approvalLabels.deploy = approval;
      };
    });
    reserved = summarize (evaluate {
      programs.hct = {
        enable = true;
        settings.approvalLabels.question = approval;
      };
    });
    personal = summarize (evaluate {
      programs.hct = {
        enable = true;
        settings = {
          personalOwners = [ "alice" ];
          personalAgents = [
            "agy"
            "codex"
          ];
          autoSelectPersonalAgent = true;
          trustAgySeatWorkspace = true;
        };
      };
    });
    trustAgySeatWorkspaces =
      map
        (
          trustAgySeatWorkspace:
          (builtins.tryEval (
            builtins.toJSON
              (evaluate {
                programs.hct.settings = { inherit trustAgySeatWorkspace; };
              }).programs.hct.settings
          )).success
        )
        [
          false
          true
          "true"
          1
        ];
    agentLists =
      map
        (
          settings:
          (builtins.tryEval (
            builtins.toJSON (evaluate { programs.hct = { inherit settings; }; }).programs.hct.settings
          )).success
        )
        [
          { personalAgents = [ "agy" ]; }
          { companyAgents = [ "agy" ]; }
          { personalAgents = [ "other" ]; }
        ];
    coordinatorNames =
      map
        (
          coordinatorName:
          (builtins.tryEval (
            builtins.toJSON
              (evaluate {
                programs.hct.settings = { inherit coordinatorName; };
              }).programs.hct.settings
          )).success
        )
        [
          "coord"
          "shop-coord"
          "shop.coord"
          "shop_1"
          "t-coord"
          ""
          "Shop-Coord"
          ".coord"
          "-coord"
          "t7"
          "t2k8"
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ];
    configPaths =
      map
        (
          value:
          (builtins.tryEval
            (evaluate {
              programs.hct.configPath = value;
            }).programs.hct.configPath
          ).success
        )
        [
          "/srv/hct.json"
          "srv/hct.json"
          ""
        ];
  };
in
runCommand "check-home-module"
  {
    nativeBuildInputs = [ jq ];
    json = builtins.toJSON data;
    passAsFile = [ "json" ];
  }
  ''
    jq -e '
      [".agents/skills/work-tree", ".claude/skills/work-tree", ".gemini/config/skills/work-tree"] as $targets
      | .disabled as $off
      | $off.packages == [] and $off.skills == {} and $off.services == {} and $off.slices == {} and $off.timers == {}
      and (.enabled
        | .failed == []
        and (.packages | sort) == ["agent-wait-graph-surreal", "hct", "surrealdb"]
        and (.skills | keys) == $targets and (.skills | [.[]] | unique | length) == 1
        and .slices.hct.Slice == {MemoryMax: "8G", MemorySwapMax: "2G"}
        and .slices.hct.Unit."X-SwitchMethod" == "keep-old"
        and .settings.personalOwners == [] and .settings.approvalLabels == {}
        and .settings.coordinatorName == "coord"
        and .settings.companyAgents == ["claude", "codex", "pi"]
        and .settings.personalAgents == ["claude", "codex", "pi"]
        and .settings.autoSelectPersonalAgent == false
        and .settings.trustAgySeatWorkspace == false
        and .settings.limitAgents and (.settings.recordMemoryRefusals | not)
        and (.settings.autoCloseCompletedChildren | not) and .settings.autoCloseIdleSeconds == 300
        and (.services."hct-check".Service
          | .Type == "oneshot" and (.ExecStart | test("/bin/hct check --scheduled$"))
          and .TimeoutStartSec == 240 and .MemoryMax == "512M" and (has("EnvironmentFile") | not))
        and .timers."hct-check".Timer.OnUnitInactiveSec == "2min"
        and .timers."hct-check".Install.WantedBy == ["timers.target"]
        and (.services."agent-wait-graph-surrealdb"
          | .Unit."X-SwitchMethod" == "keep-old" and .Unit."X-StopOnRemoval" == false
          and .Service.Restart == "on-failure" and .Service.KillMode == "process"
          and (.Install.WantedBy | index("default.target") != null)))
      and (.external
        | .settings.coordinatorName == "shop-coord"
        and (.settings.limitAgents | not) and .settings.recordMemoryRefusals
        and .settings.autoCloseCompletedChildren and .settings.autoCloseIdleSeconds == 120
        and .packages == ["hct"] and .configPath == "/srv/hct.json" and .slices.hct.Slice.MemoryMax == "10G"
        and (.services | has("agent-wait-graph-surrealdb") | not))
      and .approvals.failed == [] and .approvals.settings.approvalLabels.deploy.label == "deploy.request"
      and (.reserved.failed | length) == 1
      and .personal.settings.personalAgents == ["agy", "codex"] and .personal.settings.autoSelectPersonalAgent and .personal.settings.trustAgySeatWorkspace
      and .trustAgySeatWorkspaces == [true, true, false, false]
      and .agentLists == [true, false, false]
      and .coordinatorNames == [true, true, true, true, true, false, false, false, false, false, false, false]
      and .configPaths == [true, false, false]
    ' "$jsonPath" >/dev/null
    grep -Fq "HCT_DEFAULT_CONFIG='${enabled.programs.hct.configPath}'" ${hctOf enabled}/bin/hct
    grep -Fq "HCT_DEFAULT_CONFIG='/srv/hct.json'" ${hctOf external}/bin/hct
    grep -Fq "HCT_OWNER=\''${HCT_OWNER-'alice'}" ${hctOf enabled}/bin/hct
    jq -e '.coordinatorName == "coord" and .memoryMax == "8G" and .approvalLabels == {}' ${enabled.programs.hct.configPath} >/dev/null
    touch "$out"
  ''
