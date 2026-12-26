{
  lib,
  writeShellApplication,
  coreutils,
  openssl,
  surrealdb,
  schema,
  bindAddr ? "127.0.0.1:8789",
  namespace ? "agent_wait_graph",
  database ? "main",
}:
writeShellApplication {
  name = "agent-wait-graph-surrealdb-start";
  runtimeInputs = [
    coreutils
    openssl
    surrealdb
  ];
  text = ''
    set -euo pipefail

    config_dir="''${XDG_CONFIG_HOME:-$HOME/.config}/agent-wait-graph"
    data_dir="''${XDG_DATA_HOME:-$HOME/.local/share}/agent-wait-graph"
    env_file="$config_dir/surreal.env"
    db_path="$data_dir/surreal.db"
    bind_addr="''${AGENT_WAIT_GRAPH_SURREAL_BIND:-${bindAddr}}"

    install -d -m 700 "$config_dir" "$data_dir"

    if [ ! -f "$env_file" ]; then
      umask 077
      tmp=$(mktemp "$config_dir/surreal.env.XXXXXX")
      pass=$(openssl rand -hex 32)
      printf 'SURREAL_USER=root\nSURREAL_PASS=%s\n' "$pass" >"$tmp"
      chmod 600 "$tmp"
      mv -n "$tmp" "$env_file"
      rm -f "$tmp"
    fi

    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a

    exec surreal start \
      --bind "$bind_addr" \
      --default-namespace ${namespace} \
      --default-database ${database} \
      --import-file "${schema}" \
      "surrealkv://$db_path"
  '';
  meta = {
    description = "Start the local SurrealDB that holds the waits of hct";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux;
  };
}
