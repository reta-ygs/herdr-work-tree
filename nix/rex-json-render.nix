{
  lib,
  buildNpmPackage,
  importNpmLock,
}:
let
  root = ../rex-json-render;
  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      ../rex-json-render/package.json
      ../rex-json-render/package-lock.json
      ../rex-json-render/tsconfig.json
      ../rex-json-render/src
    ];
  };
in
buildNpmPackage {
  pname = "rex-json-render";
  version = "0.1.0";

  inherit src;

  npmDeps = importNpmLock { npmRoot = root; };
  inherit (importNpmLock) npmConfigHook;

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    npm run typecheck
    runHook postCheck
  '';

  makeWrapperArgs = [
    "--set"
    "NODE_ENV"
    "production"
  ];

  meta = {
    description = "Render @json-render/ink JSON specs inside Rex terminal panes";
    license = lib.licenses.mit;
    platforms = lib.platforms.unix;
    mainProgram = "rex-json-render";
  };
}
