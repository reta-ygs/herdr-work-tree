{
  lib,
  writeShellApplication,
  surrealdb,
  endpoint ? "http://127.0.0.1:8789",
  namespace ? "agent_wait_graph",
  database ? "main",
}:
writeShellApplication {
  name = "agent-wait-graph-surreal";
  runtimeInputs = [ surrealdb ];
  excludeShellChecks = [ "SC1090" ];
  text = ''
    set -euo pipefail

    config_dir="''${XDG_CONFIG_HOME:-$HOME/.config}/agent-wait-graph"
    env_file="$config_dir/surreal.env"
    endpoint="''${AGENT_WAIT_GRAPH_SURREAL_ENDPOINT:-${endpoint}}"

    if [ ! -r "$env_file" ]; then
      printf 'agent-wait-graph-surreal: missing credentials file: %s (is agent-wait-graph-surrealdb.service running?)\n' "$env_file" >&2
      exit 1
    fi

    set -a
    source "$env_file"
    set +a

    export SURREAL_NAMESPACE="''${SURREAL_NAMESPACE:-${namespace}}"
    export SURREAL_DATABASE="''${SURREAL_DATABASE:-${database}}"

    if [ "$#" -eq 0 ]; then
      set -- sql --json --hide-welcome --multi
    fi

    subcmd="$1"
    shift

    case "$subcmd" in
      sql)
        cd /
        exec surreal sql --endpoint "$endpoint" "$@"
        ;;
      import|export)
        exec surreal "$subcmd" --endpoint "$endpoint" "$@"
        ;;
      is-ready|isready)
        exec surreal is-ready --endpoint "$endpoint" "$@"
        ;;
      *)
        exec surreal "$subcmd" "$@"
        ;;
    esac
  '';
  meta = {
    description = "Run the SurrealDB client against the local store of hct";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux;
  };
}
