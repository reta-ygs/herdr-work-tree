{
  lib,
  stdenv,
  makeWrapper,
  coreutils,
  gh,
  git,
  nodejs,
  herdr-core,
  agent-wait-graph-surreal,
  rex-json-render,
  systemd,
  owner ? null,
  configPath ? null,
}:
let
  runtimePath = lib.makeBinPath [
    herdr-core
    agent-wait-graph-surreal
    rex-json-render
    coreutils
    systemd
  ];
  fallbackPath = lib.makeBinPath [
    gh
    git
  ];
  catalog = "${rex-json-render}/lib/node_modules/rex-json-render/dist/catalog.mjs";
in
stdenv.mkDerivation {
  pname = "hct";
  version = "0.7.1";

  src = ../src;
  strictDeps = true;
  nativeBuildInputs = [ makeWrapper ];

  buildPhase = ''
    runHook preBuild
    $CC -std=gnu17 -O2 -Wall -Wextra -Werror \
      -DHCT_BIN="\"$out/bin/hct\"" -DSYSTEMD_BIN='"${systemd}/bin"' -o hct-seat seat.c
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    test -r ${catalog}
    install -Dm644 -t "$out/libexec/hct" *.mjs categories.json
    install -Dm644 -t "$out/libexec/hct/web" web/*
    install -Dm755 hct-seat "$out/libexec/hct/hct-seat"
    makeWrapper ${lib.getExe nodejs} "$out/bin/hct" \
      --add-flags "$out/libexec/hct/hct.mjs" \
      --set HCT_CATALOG ${catalog} \
      --set HCT_SEAT "$out/libexec/hct/hct-seat" \
      ${
        lib.optionalString (configPath != null) "--set HCT_DEFAULT_CONFIG ${lib.escapeShellArg configPath}"
      } \
      ${lib.optionalString (owner != null) "--set-default HCT_OWNER ${lib.escapeShellArg owner}"} \
      --prefix PATH : ${lib.escapeShellArg runtimePath} \
      --suffix PATH : ${lib.escapeShellArg fallbackPath}
    runHook postInstall
  '';

  passthru = { inherit runtimePath catalog; };

  meta = {
    description = "Show where agent work is stopped and resume it from one board";
    license = lib.licenses.mit;
    mainProgram = "hct";
    platforms = lib.platforms.linux;
  };
}
