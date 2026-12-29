{
  lib,
  writeText,
  bash,
  coreutils,
  findutils,
  gawk,
  git,
  gnugrep,
  gnused,
  jq,
  nodejs,
  procps,
  python3,
  util-linux,
  agent-wait-graph-surreal,
  agent-wait-graph-surrealdb-start,
  hct,
  hct-view,
  herdr-core,
  rex-json-render,
}:
let
  tools = lib.makeBinPath [
    bash
    coreutils
    findutils
    gawk
    git
    gnugrep
    gnused
    jq
    procps
    util-linux
  ];
  configuredHct =
    personalAgents:
    lib.getExe' (hct.override {
      configPath = toString (
        writeText "hct-config.json" (
          builtins.toJSON {
            inherit personalAgents;
            personalOwners = [ "alice" ];
            minAvailable = "1M";
            memoryMax = "2G";
          }
        )
      );
    }) "hct";
  variables = {
    AGENT_WAIT_GRAPH_TEST_CLI = lib.getExe agent-wait-graph-surreal;
    AGENT_WAIT_GRAPH_TEST_PYTHON = lib.getExe python3;
    AGENT_WAIT_GRAPH_TEST_START = lib.getExe agent-wait-graph-surrealdb-start;
    HCT_CATALOG = "${rex-json-render}/lib/node_modules/rex-json-render/dist/catalog.mjs";
    HCT_VIEW = lib.getExe hct-view;
    HCT_TEST_NODE = "${nodejs}";
    HCT_TEST_PACKAGE = "${hct}";
    HCT_TEST_RESTRICTED_BIN = configuredHct [
      "codex"
      "claude"
    ];
    HCT_TEST_EXPANDED_BIN = configuredHct [
      "codex"
      "claude"
      "agy"
    ];
    HCT_TEST_RECORDER = lib.getExe' util-linux "script";
    HCT_TEST_RUNTIME_PATH = hct.runtimePath;
    HCT_TEST_SETSID = lib.getExe' util-linux "setsid";
    HCT_TEST_SURREAL_START = lib.getExe agent-wait-graph-surrealdb-start;
    REX_JSON_RENDER_TEST_HC = lib.getExe herdr-core;
    REX_JSON_RENDER_TEST_PACKAGE = "${rex-json-render}";
    REX_JSON_RENDER_TEST_RECORDER = lib.getExe' util-linux "script";
  };
in
writeText "hct-test-environment" ''
  ${lib.toShellVars variables}
  export ${lib.concatStringsSep " " (lib.attrNames variables)}
  export PATH=${lib.escapeShellArg tools}:"$PATH"
''
