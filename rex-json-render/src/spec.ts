import { compileSpecStream, type Spec } from "@json-render/core";

export interface ParseResult {
  spec: Spec;
  format: "json" | "jsonl";
}

function isSpecObject(value: unknown): value is Spec {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.root === "string" &&
    candidate.root.length > 0 &&
    typeof candidate.elements === "object" &&
    candidate.elements !== null &&
    !Array.isArray(candidate.elements)
  );
}

const LINK_ENDED_BY_ST = /(\u001b\]8;[^\u0007\u001b]*)\u001b\\/g;

function endLinksWithBell<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(LINK_ENDED_BY_ST, "$1\u0007") as T;
  }
  if (Array.isArray(value)) {
    return value.map(endLinksWithBell) as T;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, endLinksWithBell(child)])) as T;
  }
  return value;
}

export function parseSpecText(raw: string): ParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty input: expected a json-render Spec JSON or JSONL SpecStream.");
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isSpecObject(parsed)) {
      return { spec: endLinksWithBell(parsed), format: "json" };
    }
    throw new Error(
      'JSON parsed successfully, but it is not a valid Spec (requires non-empty string "root" and object "elements").',
    );
  } catch (jsonErr) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const looksLikeJsonl =
      lines.length > 0 &&
      lines.every((line) => line.startsWith("{") && line.endsWith("}"));

    if (looksLikeJsonl) {
      const compiled: unknown = compileSpecStream(lines.join("\n"));
      if (isSpecObject(compiled)) {
        return { spec: endLinksWithBell(compiled), format: "jsonl" };
      }
    }

    const message = jsonErr instanceof Error ? jsonErr.message : String(jsonErr);
    throw new Error(`Failed to parse Spec JSON/JSONL: ${message}`);
  }
}

export const DEMO_SPEC: Spec = {
  root: "root",
  state: {
    activeTab: "overview",
    selectedEnv: "staging",
  },
  elements: {
    root: {
      type: "Box",
      props: {
        flexDirection: "column",
        gap: 1,
        padding: 1,
      },
      children: ["header", "tabs", "overviewPanel", "metricsPanel", "markdownPanel"],
    },
    header: {
      type: "Box",
      props: {
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "center",
      },
      children: ["title", "badge"],
    },
    title: {
      type: "Heading",
      props: {
        text: "Rex + json-render TUI Demo",
        level: "h1",
        color: "cyan",
      },
      children: [],
    },
    badge: {
      type: "Badge",
      props: {
        label: "@json-render/ink",
        variant: "success",
      },
      children: [],
    },
    tabs: {
      type: "Tabs",
      props: {
        value: { $bindState: "/activeTab" },
        color: "cyan",
        tabs: [
          { label: "Overview", value: "overview", icon: "◆" },
          { label: "Metrics", value: "metrics", icon: "▲" },
          { label: "Markdown", value: "markdown", icon: "≡" },
        ],
      },
      children: [],
    },
    overviewPanel: {
      type: "Box",
      visible: { $state: "/activeTab", eq: "overview" },
      props: {
        flexDirection: "column",
        gap: 1,
      },
      children: ["overviewCallout", "envSelect", "selectedEnvKv", "serviceTable"],
    },
    overviewCallout: {
      type: "Callout",
      props: {
        type: "tip",
        title: "Interactive TUI inside Rex",
        content:
          "Use Tab to switch focus, Left/Right arrows on Tabs, and Up/Down on Select. Run with --watch <spec.json> to live-reload agent output.",
      },
      children: [],
    },
    envSelect: {
      type: "Select",
      props: {
        label: "Target environment",
        value: { $bindState: "/selectedEnv" },
        options: [
          { label: "staging", value: "staging" },
          { label: "production", value: "production" },
          { label: "local", value: "local" },
        ],
      },
      children: [],
    },
    selectedEnvKv: {
      type: "KeyValue",
      props: {
        label: "Selected",
        value: { $state: "/selectedEnv" },
        labelColor: "yellow",
      },
      children: [],
    },
    serviceTable: {
      type: "Table",
      props: {
        headerColor: "cyan",
        borderStyle: "round",
        columns: [
          { header: "Component", key: "name", width: 22 },
          { header: "Transport", key: "transport", width: 16 },
          { header: "Status", key: "status", width: 12 },
        ],
        rows: [
          { name: "web-server", transport: "HTTPS", status: "running" },
          { name: "herdr-core (hc)", transport: "Unix socket", status: "running" },
          { name: "rex-json-render", transport: "TTY / Ink", status: "ready" },
        ],
      },
      children: [],
    },
    metricsPanel: {
      type: "Box",
      visible: { $state: "/activeTab", eq: "metrics" },
      props: {
        flexDirection: "column",
        gap: 1,
      },
      children: ["metricRow", "sparkline", "barChart", "progress"],
    },
    metricRow: {
      type: "Box",
      props: {
        flexDirection: "row",
        gap: 3,
      },
      children: ["metricSessions", "metricLatency", "metricErrors"],
    },
    metricSessions: {
      type: "Metric",
      props: {
        label: "Active Panes",
        value: "6",
        detail: "+2 today",
        trend: "up",
      },
      children: [],
    },
    metricLatency: {
      type: "Metric",
      props: {
        label: "Render Time",
        value: "4.2ms",
        detail: "Ink layout",
        trend: "neutral",
      },
      children: [],
    },
    metricErrors: {
      type: "Metric",
      props: {
        label: "Spec Errors",
        value: "0",
        detail: "validated",
        trend: "down",
      },
      children: [],
    },
    sparkline: {
      type: "Sparkline",
      props: {
        label: "Events / min",
        color: "green",
        data: [3, 5, 4, 8, 12, 9, 15, 11, 14, 18, 16, 20],
      },
      children: [],
    },
    barChart: {
      type: "BarChart",
      props: {
        showPercentage: true,
        data: [
          { label: "Claude / Pi", value: 45, color: "cyan" },
          { label: "Codex", value: 30, color: "green" },
          { label: "Shell", value: 25, color: "yellow" },
        ],
      },
      children: [],
    },
    progress: {
      type: "ProgressBar",
      props: {
        label: "Build progress",
        progress: 0.78,
        width: 32,
        color: "cyan",
      },
      children: [],
    },
    markdownPanel: {
      type: "Card",
      visible: { $state: "/activeTab", eq: "markdown" },
      props: {
        title: "Markdown Component",
        padding: 1,
      },
      children: ["markdownContent"],
    },
    markdownContent: {
      type: "Markdown",
      props: {
        text: [
          "## Supported Workflows",
          "",
          "- Pipe JSON specs: `cat spec.json | rex-json-render`",
          "- Live-watch agent output: `rex-json-render --watch /tmp/ui.json`",
          "- Print LLM catalog prompt: `rex-json-render --prompt`",
          "- Validate spec in CI/agent: `rex-json-render --check spec.json`",
        ].join("\n"),
      },
      children: [],
    },
  },
};
