{
  lib,
  rustPlatform,
}:
let
  src = lib.fileset.toSource {
    root = ../hct-view;
    fileset = lib.fileset.unions [
      ../hct-view/Cargo.toml
      ../hct-view/Cargo.lock
      ../hct-view/src
    ];
  };
in
rustPlatform.buildRustPackage {
  pname = "hct-view";
  version = "0.5.0";
  inherit src;

  cargoLock.lockFile = ../hct-view/Cargo.lock;

  meta = {
    description = "Ratatui terminal UI for hct view";
    license = lib.licenses.mit;
    mainProgram = "hct-view";
    platforms = lib.platforms.linux;
  };
}
