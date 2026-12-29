{
  description = "Work tree board and seats for coding agents on herdr-core";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    nix-packages = {
      url = "github:reta-ygs/nix-packages";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    agent-wait-graph = {
      url = "github:reta-ygs/agent-wait-graph";
      flake = false;
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      nix-packages,
      agent-wait-graph,
    }:
    let
      inherit (nixpkgs) lib;
      forAllSystems =
        build:
        lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (
          system: build system nixpkgs.legacyPackages.${system}
        );
      homeModule = import ./nix/home-module.nix { inherit nix-packages agent-wait-graph; };
    in
    {
      packages = forAllSystems (
        system: pkgs:
        let
          inherit (nix-packages.packages.${system}) herdr-core surrealdb;
          rex-json-render = pkgs.callPackage ./nix/rex-json-render.nix { };
          hct-view = pkgs.callPackage ./nix/hct-view.nix { };
          agent-wait-graph-surreal = pkgs.callPackage ./nix/agent-wait-graph-surreal.nix {
            inherit surrealdb;
          };
          hct = pkgs.callPackage ./nix/hct.nix {
            inherit herdr-core agent-wait-graph-surreal hct-view;
          };
        in
        {
          inherit
            agent-wait-graph-surreal
            hct
            hct-view
            rex-json-render
            ;
          default = hct;
          agent-wait-graph-surrealdb-start = pkgs.callPackage ./nix/surrealdb-start.nix {
            inherit surrealdb;
            schema = "${agent-wait-graph}/examples/stores/surrealdb/schema.surql";
          };
        }
      );

      legacyPackages = forAllSystems (
        system: pkgs: {
          test-environment = pkgs.callPackage ./nix/test-environment.nix {
            inherit (nix-packages.packages.${system}) herdr-core;
            inherit (self.packages.${system})
              agent-wait-graph-surreal
              agent-wait-graph-surrealdb-start
              hct
              hct-view
              rex-json-render
              ;
          };
        }
      );

      homeModules.default = homeModule;

      checks = forAllSystems (
        system: pkgs:
        removeAttrs self.packages.${system} [ "default" ]
        // {
          inherit (self.legacyPackages.${system}) test-environment;
          home-module = pkgs.callPackage ./tests/home-module.nix { inherit homeModule; };
          formatting = pkgs.runCommand "check-nixfmt" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
            nixfmt --check ${./flake.nix} ${./nix}/*.nix ${./tests/home-module.nix}
            touch "$out"
          '';
        }
      );

      formatter = forAllSystems (_: pkgs: pkgs.nixfmt-tree);
    };
}
