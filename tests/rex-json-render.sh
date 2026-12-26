#!/usr/bin/env bash
set -euo pipefail

for name in REX_JSON_RENDER_TEST_HC REX_JSON_RENDER_TEST_PACKAGE REX_JSON_RENDER_TEST_RECORDER; do
  [ -n "${!name:-}" ] || { printf 'rex-json-render: set %s\n' "$name" >&2; exit 1; }
done
core=$REX_JSON_RENDER_TEST_HC
rex_json_render=$REX_JSON_RENDER_TEST_PACKAGE
recorder=$REX_JSON_RENDER_TEST_RECORDER
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

"$rex_json_render/bin/rex-json-render" --help >/dev/null
"$rex_json_render/bin/rex-json-render" --prompt | grep -q 'OUTPUT FORMAT'
printf '{"root":"main","elements":{"main":{"type":"Text","props":{"text":"ok"},"children":[]}}}\n' \
  | "$rex_json_render/bin/rex-json-render" --check \
  | jq -e '.ok == true and .format == "json" and .root == "main" and .elements == 1' >/dev/null
printf '{"op":"add","path":"/root","value":"main"}\n{"op":"add","path":"/elements/main","value":{"type":"Text","props":{"text":"ok"},"children":[]}}\n' \
  | "$rex_json_render/bin/rex-json-render" --check \
  | jq -e '.ok == true and .format == "jsonl" and .root == "main" and .elements == 1' >/dev/null
"$rex_json_render/bin/rex-json-render" --demo --once --state-out "$WORK/state.json" | grep -q 'Rex + json-render TUI Demo'
jq -e '.activeTab == "overview" and .selectedEnv == "staging"' "$WORK/state.json" >/dev/null
cat >"$WORK/measures.mjs" <<'EOF'
import fs from 'node:fs';
process.on('exit', () => fs.writeFileSync(process.env.MEASURES, String(performance.getEntriesByType('measure').length)));
EOF
MEASURES="$WORK/measures" NODE_ENV=development NODE_OPTIONS="--import=$WORK/measures.mjs" \
  "$rex_json_render/bin/rex-json-render" --demo --once >/dev/null
[[ $(<"$WORK/measures") == 0 ]] || {
  echo "FAIL: rex-json-render keeps a record of every redraw" >&2
  exit 1
}

(
  hc() {
    env -u HC_TERMINAL_ID HOME="$WORK/reload/home" XDG_STATE_HOME="$WORK/reload/state" \
      XDG_CONFIG_HOME="$WORK/reload/config" XDG_RUNTIME_DIR="$WORK/reload/run" \
      HC_SESSION=rex-json-render-test HC_SOCKET="$WORK/reload/core.sock" "$core" "$@"
  }
  mkdir -p "$WORK/reload/home" "$WORK/reload/run"
  trap 'hc server stop >/dev/null 2>&1 || true' EXIT
  write_spec() {
    jq -n --arg bind "$1" --arg color "$2" --args '{
      root: "root",
      state: {picked: "", color: $color},
      elements: {
        root: {type: "Box", props: {flexDirection: "column"}, children: ["rows"]},
        rows: {
          type: "Select",
          props: {value: {"$bindState": $bind}, options: [$ARGS.positional[] | {label: "row \(.)", value: .}]},
          children: []
        }
      }
    }' "${@:3}" >"$WORK/reload/spec.tmp"
    mv "$WORK/reload/spec.tmp" "$WORK/reload/spec.json"
  }
  wait_state() {
    for _ in {1..100}; do
      jq -e "$1" "$WORK/reload/state.json" >/dev/null 2>&1 && return 0
      sleep 0.1
    done
    cat "$WORK/reload/state.json" >&2
    return 1
  }
  wait_screen() {
    for _ in {1..50}; do
      hc read --lines 0 reload | grep -Fxq "$1" && return 0
      sleep 0.1
    done
    hc read --lines 0 reload >&2
    return 1
  }
  write_spec /picked red a b c
  hc run --bg --no-parent --name reload "$rex_json_render/bin/rex-json-render" --no-chrome \
    --watch "$WORK/reload/spec.json" --state-out "$WORK/reload/state.json" >/dev/null
  wait_screen '❯ row a'
  for _ in {1..5}; do
    hc keys reload down >/dev/null
    wait_screen '❯ row b' 2>/dev/null && break
  done
  hc keys reload enter down >/dev/null
  wait_screen '❯ row c'
  wait_state '.picked == "b" and .color == "red"'
  write_spec /picked blue x c b a
  wait_screen '  row x'
  wait_screen '❯ row c'
  wait_state '.picked == "b" and .color == "blue"'
  write_spec /other blue x c b a
  wait_screen '❯ row x'
  wait_state '.picked == ""'

  write_spec /picked red a b c
  rm "$WORK/reload/state.json"
  hc run --bg --no-parent --name keyed bash -c '"$@"; echo "exit $?"; exec sleep 600' keyed \
    "$rex_json_render/bin/rex-json-render" --no-chrome --watch "$WORK/reload/spec.json" \
    --state-out "$WORK/reload/state.json" --key o=11 >/dev/null
  wait_keyed() {
    for _ in {1..50}; do
      hc read --lines 0 "${2:-keyed}" | grep -Fxq "$1" && return 0
      sleep 0.1
    done
    hc read --lines 0 "${2:-keyed}" >&2
    return 1
  }
  wait_keyed '❯ row a'
  for _ in {1..5}; do
    hc keys keyed down >/dev/null
    wait_keyed '❯ row b' 2>/dev/null && break
  done
  hc keys keyed x o >/dev/null
  wait_keyed 'exit 11'
  wait_state '.picked == "b"'
  ! "$rex_json_render/bin/rex-json-render" --demo --once --key oo=11 2>"$WORK/reload/key.err"
  grep -q -- '--key requires' "$WORK/reload/key.err"

  write_entries() {
    jq -n '{
      root: "root",
      state: {tab: "one", cursor: "b", picked: ""},
      elements: {
        root: {type: "Box", props: {flexDirection: "column"}, children: ["tabs", "list"]},
        tabs: {type: "Tabs", props: {value: {"$bindState": "/tab"}, tabs: [{label: "One", value: "one"}, {label: "Two", value: "two"}]}, children: []},
        list: {
          type: "EntryList",
          props: {
            value: {"$bindState": "/picked"}, cursor: {"$bindState": "/cursor"}, height: 6,
            sections: [{
              title: [{text: "Failed", color: "red"}],
              entries: [$ARGS.positional[] | {value: ., lines: [[{text: "entry \(.)", bold: true}], [{text: "about \(.)", dimColor: true}]]}]
            }]
          },
          children: []
        }
      }
    }' --args "$@" >"$WORK/reload/spec.tmp"
    mv "$WORK/reload/spec.tmp" "$WORK/reload/spec.json"
  }
  write_entries a b c d
  "$rex_json_render/bin/rex-json-render" --check "$WORK/reload/spec.json" | jq -e '.ok == true' >/dev/null
  wait_screen '❯ entry b'
  wait_screen '  about b'
  wait_screen '[One]  Two'
  wait_screen '  ↓ 2'
  hc keys reload down >/dev/null
  wait_screen '❯ entry c'
  wait_state '.cursor == "c" and .picked == ""'
  write_entries d x c a
  wait_screen '  entry x'
  wait_screen '❯ entry c'
  hc keys reload enter right >/dev/null
  wait_screen ' One  [Two]'
  wait_state '.cursor == "c" and .picked == "c" and .tab == "two"'
  write_entries d x
  wait_screen '❯ entry x'

  write_entries a b c d
  hc run --bg --no-parent --name keyed-list bash -c '"$@"; echo "exit $?"; exec sleep 600' keyed-list \
    "$rex_json_render/bin/rex-json-render" --no-chrome --watch "$WORK/reload/spec.json" \
    --state-out "$WORK/reload/keyed.json" --key o=11 >/dev/null
  wait_keyed '❯ entry b' keyed-list
  hc keys keyed-list right >/dev/null
  wait_keyed ' One  [Two]' keyed-list
  hc keys keyed-list down >/dev/null
  wait_keyed '❯ entry c' keyed-list
  hc keys keyed-list x o >/dev/null
  wait_keyed 'exit 11' keyed-list
  jq -e '.picked == "c" and .cursor == "c" and .tab == "two"' "$WORK/reload/keyed.json" >/dev/null
  write_entries d x
  wait_screen '❯ entry x'

  write_entries a b c d e
  wait_screen '❯ entry b'
  hc keys reload down >/dev/null
  wait_screen '❯ entry c'
  screen=$(hc read --lines 0 reload)
  [ "$(grep -cE '^(❯| ) entry ' <<<"$screen")" -eq "$(grep -c '^  about ' <<<"$screen")" ]
  jq '.elements.list.props |= (.fallback = "b" | .sections[0].entries |= map(select(.value != "c")))' "$WORK/reload/spec.json" >"$WORK/reload/spec.tmp"
  mv "$WORK/reload/spec.tmp" "$WORK/reload/spec.json"
  wait_screen '❯ entry b'
  wait_state '.cursor == "b"'
  write_entries d x
  wait_screen '❯ entry x'

  cat >"$WORK/reload/press.mjs" <<'EOF'
const write = process.stdout.write;
process.stdout.write = function (text, ...rest) {
  const written = write.call(this, text, ...rest);
  if (String(text).includes(process.env.PRESS_AFTER)) {
    process.stdout.write = write;
    process.stdin.push(`\u001b[${process.env.PRESS_CODE}`);
    for (const end = performance.now() + 50; performance.now() < end;);
  }
  return written;
};
EOF
  press_during() {
    hc run --bg --no-parent --name "$1" env PRESS_AFTER="$2" PRESS_CODE="$3" NODE_OPTIONS="--import=$WORK/reload/press.mjs" \
      "$rex_json_render/bin/rex-json-render" --no-chrome --watch "$WORK/reload/spec.json" \
      --state-out "$WORK/reload/pressed.json" >/dev/null
  }
  write_entries a b c d
  press_during pressed-list 'entry new' B
  wait_keyed '❯ entry b' pressed-list
  write_entries b new c d
  wait_keyed '❯ entry new' pressed-list
  write_spec /picked red a b c
  press_during pressed-select 'row new' B
  wait_keyed '❯ row a' pressed-select
  write_spec /picked red new a b c
  wait_keyed '❯ row b' pressed-select
  write_tabs() {
    jq -n '{root: "tabs", state: {tab: "b"}, elements: {tabs: {
      type: "Tabs", props: {value: {"$bindState": "/tab"}, tabs: ($ARGS.positional | map({label: "tab \(.)", value: .}))}, children: []
    }}}' --args "$@" >"$WORK/reload/next.json"
    mv "$WORK/reload/next.json" "$WORK/reload/spec.json"
  }
  write_tabs a b c
  press_during pressed-tabs 'tab new' C
  wait_keyed ' tab a  [tab b]  tab c' pressed-tabs
  write_tabs a b new c
  wait_keyed ' tab a   tab b  [tab new]  tab c' pressed-tabs

  for change in '.height = 3.5' '.height = -2.5' '.spacing = 1000000000' '.spacing = 1.5'; do
    write_entries a b c d
    jq ".elements.list.props |= ($change | .sections += [{entries: [{value: \"z\", lines: [[{text: \"entry z\"}]]}]}])" "$WORK/reload/spec.json" >"$WORK/reload/odd.json"
    timeout 20 "$rex_json_render/bin/rex-json-render" --no-chrome --once "$WORK/reload/odd.json" >"$WORK/reload/odd.txt" 2>&1
    grep -q '❯ entry b' "$WORK/reload/odd.txt"
    [ "$(wc -l <"$WORK/reload/odd.txt")" -lt 30 ]
  done
  write_entries a b c d
  jq '.elements.list.props |= (.active = false | .cursor = "gone" | .value = null)' "$WORK/reload/spec.json" >"$WORK/reload/odd.json"
  timeout 20 "$rex_json_render/bin/rex-json-render" --no-chrome --once "$WORK/reload/odd.json" >"$WORK/reload/odd.txt" 2>&1
  grep -q '  entry a' "$WORK/reload/odd.txt"
  ! grep -q '›' "$WORK/reload/odd.txt" || exit 1
  jq '.elements.list.props.cursor = "b"' "$WORK/reload/odd.json" >"$WORK/reload/marked.json"
  timeout 20 "$rex_json_render/bin/rex-json-render" --no-chrome --once "$WORK/reload/marked.json" >"$WORK/reload/odd.txt" 2>&1
  grep -q '› entry b' "$WORK/reload/odd.txt"
  write_entries d x

  record() {
    env -u FORCE_COLOR -u CI TERM=xterm-256color "$1" "$recorder" -qec \
      "stty cols 80 rows 24; $rex_json_render/bin/rex-json-render --no-chrome --once $WORK/reload/spec.json" /dev/null </dev/null
  }
  colour=$'\e\\[(3[0-7]|9[0-7]|38;[0-9;]+)m'
  coloured=$(record NO_COLOR=)
  plain=$(record NO_COLOR=1)
  grep -qE "$colour" <<<"$coloured"
  grep -q 'entry x' <<<"$plain"
  ! grep -qE "$colour" <<<"$plain" || exit 1
)

printf 'PASS: rex-json-render TUI\n'
