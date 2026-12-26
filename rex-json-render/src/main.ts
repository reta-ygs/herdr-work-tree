#!/usr/bin/env node
if (process.env.NO_COLOR && !process.env.FORCE_COLOR) {
  process.env.FORCE_COLOR = "0";
  delete process.env.NO_COLOR;
}
await import("./cli.js");
