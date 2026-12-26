import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink";
import { App } from "./App.js";
import { getCatalogPrompt } from "./catalog.js";
import { parseExitKey } from "./keys.js";
import { DEMO_SPEC, parseSpecText } from "./spec.js";

function createFallbackStdin(): NodeJS.ReadStream {
  const stream = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  stream.setRawMode = () => stream;
  stream.ref = () => stream;
  stream.unref = () => stream;
  return stream;
}

interface CliOptions {
  file?: string;
  watch: boolean;
  demo: boolean;
  prompt: boolean;
  check: boolean;
  once: boolean;
  noChrome: boolean;
  help: boolean;
  stateOut?: string;
  exitKeys: Map<string, number>;
}

function printHelp(): void {
  process.stdout.write(`rex-json-render - Render @json-render/ink specs inside Rex terminal panes

Usage:
  rex-json-render [options] [file]

Options:
  -w, --watch             Watch file for changes and live-reload
      --demo              Render the built-in interactive demo spec
      --prompt            Print the LLM catalog system prompt and exit
      --check             Validate the spec file/stdin and exit without rendering
      --once              Render once and exit (useful for snapshots/tests)
      --state-out <file>  Write state changes to a JSON file
      --key <key>=<code>  Let a key choose the highlighted Select or EntryList
                          row and exit with this code (repeatable)
      --no-chrome         Hide the bottom status bar
  -h, --help              Show this help message

Examples:
  rex-json-render --demo
  rex-json-render --watch /tmp/ui.json
  cat spec.json | rex-json-render
  rex-json-render --prompt
`);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    watch: false,
    demo: false,
    prompt: false,
    check: false,
    once: false,
    noChrome: false,
    help: false,
    exitKeys: new Map(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-w":
      case "--watch":
        opts.watch = true;
        break;
      case "--demo":
        opts.demo = true;
        break;
      case "--prompt":
        opts.prompt = true;
        break;
      case "--check":
        opts.check = true;
        break;
      case "--once":
        opts.once = true;
        break;
      case "--no-chrome":
        opts.noChrome = true;
        break;
      case "--state-out": {
        const next = argv[i + 1];
        if (!next) {
          throw new Error("--state-out requires a file path");
        }
        opts.stateOut = path.resolve(next);
        i += 1;
        break;
      }
      case "--key": {
        const [key, code] = parseExitKey(argv[i + 1]);
        opts.exitKeys.set(key, code);
        i += 1;
        break;
      }
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        if (opts.file) {
          throw new Error(`Unexpected extra argument: ${arg}`);
        }
        opts.file = arg;
        break;
    }
  }

  return opts;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.prompt) {
    process.stdout.write(`${getCatalogPrompt()}\n`);
    return;
  }

  if (opts.watch && !opts.file) {
    throw new Error("--watch requires a file path");
  }

  if (opts.check) {
    const raw = opts.file
      ? fs.readFileSync(path.resolve(opts.file), "utf8")
      : await readStdin();
    const { spec, format } = parseSpecText(raw);
    const elementCount = Object.keys(spec.elements).length;
    process.stdout.write(
      `${JSON.stringify({ ok: true, format, root: spec.root, elements: elementCount })}\n`,
    );
    return;
  }

  let initialSpec = null;
  let initialError: string | null = null;
  let sourceLabel = "demo";
  let watchPath: string | undefined;

  if (opts.demo || (!opts.file && process.stdin.isTTY)) {
    initialSpec = DEMO_SPEC;
    sourceLabel = "demo";
  } else if (opts.file) {
    const resolved = path.resolve(opts.file);
    sourceLabel = path.basename(resolved);
    if (opts.watch) {
      watchPath = resolved;
    }
    try {
      const raw = fs.readFileSync(resolved, "utf8");
      initialSpec = parseSpecText(raw).spec;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!opts.watch) {
        throw new Error(message);
      }
      initialError = message;
    }
  } else {
    const raw = await readStdin();
    initialSpec = parseSpecText(raw).spec;
    sourceLabel = "stdin";
  }

  const useFallbackStdin = opts.once || !process.stdin.isTTY;
  const stdin = useFallbackStdin ? createFallbackStdin() : process.stdin;

  const instance = render(
    <App
      initialSpec={initialSpec}
      initialError={initialError}
      sourceLabel={sourceLabel}
      watchPath={watchPath}
      stateOutPath={opts.stateOut}
      showChrome={!opts.noChrome}
      exitAfterRender={opts.once}
      exitKeys={opts.exitKeys}
    />,
    { stdin },
  );

  await instance.waitUntilExit();
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`rex-json-render: ${message}\n`);
  process.exit(1);
});
