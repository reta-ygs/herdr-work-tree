import React, { useContext, useEffect, useReducer, useRef } from "react";
import { Box, Text } from "ink";
import { useBoundProp, type ComponentRenderProps } from "@json-render/ink";
import { MAX_SPACING } from "./catalog.js";
import { ExitKeysContext, useLatestInput } from "./keys.js";

interface Span {
  text: string;
  color?: string | null;
  bold?: boolean | null;
  dimColor?: boolean | null;
}

interface Entry {
  value: string;
  lines: Span[][];
}

interface Section {
  title?: Span[] | null;
  entries: Entry[];
}

export interface EntryListProps {
  sections?: Section[];
  value?: string | null;
  cursor?: string | null;
  height?: number | null;
  spacing?: number | null;
  active?: boolean | null;
  fallback?: string | null;
}

interface Row {
  key: string;
  entry: number;
  line: number;
  spans: Span[];
}

const ACCENT = "cyan";
const MIN_HEIGHT = 3;
const HOLD_TICKS = 10;
const HOLD_TICK_MS = 50;

const toWhole = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;

function layRows(sections: Section[], spacing: number): Row[] {
  const rows: Row[] = [];
  let entry = 0;
  sections.forEach((section, index) => {
    if (index > 0) {
      for (let blank = 0; blank < spacing; blank += 1) {
        rows.push({ key: `blank:${index}:${blank}`, entry: -1, line: 0, spans: [] });
      }
    }
    if (section.title) {
      rows.push({ key: `title:${index}`, entry: -1, line: 0, spans: section.title });
    }
    for (const { value, lines } of section.entries) {
      lines.forEach((spans, line) => rows.push({ key: `entry:${value}:${line}`, entry, line, spans }));
      entry += 1;
    }
  });
  return rows;
}

interface Window {
  start: number;
  end: number;
}

function openWindow(rows: Row[], from: number, capacity: number): Window {
  const start = from <= 1 ? 0 : from;
  const room = capacity - Number(start > 0);
  if (start + room >= rows.length) {
    return { start, end: rows.length };
  }
  const limit = start + room - 1;
  let end = limit;
  while (end > start && rows[end].line > 0) {
    end -= 1;
  }
  while (end > start && rows[end - 1].entry === -1) {
    end -= 1;
  }
  return { start, end: end > start ? end : limit };
}

function chooseWindow(rows: Row[], index: number, capacity: number, previous: number): Window {
  const first = Math.max(0, rows.findIndex((row) => row.entry === index));
  const last = first + Math.max(1, rows.filter((row) => row.entry === index).length) - 1;
  let top = first;
  while (top > 0 && rows[top - 1].entry === -1 && rows[top - 1].spans.length > 0) {
    top -= 1;
  }
  const starts = rows.flatMap((row, at) => (row.line === 0 && row.spans.length > 0 && at <= first ? [at] : []));
  const windows = starts.map((start) => openWindow(rows, start, capacity));
  const shown = windows.filter(({ start, end }) => start <= first && last < end);
  if (shown.length === 0) {
    return openWindow(rows, first, capacity);
  }
  const full = shown.find(({ end }) => end === rows.length);
  const wanted = Math.min(previous, top, full?.start ?? Infinity);
  return shown.find(({ start }) => start >= wanted) ?? shown[shown.length - 1];
}

function countEntries(rows: Row[]): number {
  return new Set(rows.filter((row) => row.entry >= 0 && row.line === 0).map((row) => row.entry)).size;
}

export function EntryList({
  element,
  emit,
  bindings,
}: ComponentRenderProps<EntryListProps>): React.ReactElement {
  const { sections: given, value, cursor: givenCursor, height, spacing, active, fallback } = element.props;
  const sections = given ?? [];
  const values = sections.flatMap((section) => section.entries.map((entry) => entry.value));
  const [, setSelected] = useBoundProp<string>(value ?? "", bindings?.value);
  const [boundCursor, setCursor] = useBoundProp<string>(givenCursor ?? value ?? "", bindings?.cursor);
  const cursor = boundCursor ?? "";
  const positionRef = useRef({ value: cursor, index: 0, given: cursor, replaced: 0, held: 0 });
  const startRef = useRef(0);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const isActive = active !== false;
  const exitKeys = useContext(ExitKeysContext);

  const position = positionRef.current;
  if (position.given !== cursor) {
    position.given = cursor;
    position.value = cursor;
  }
  const found = values.indexOf(position.value);
  const replacement = fallback ? values.indexOf(fallback) : -1;
  const isUnmarked = !isActive && found < 0 && replacement < 0;
  if (found >= 0) {
    position.index = found;
  } else if (replacement >= 0) {
    position.index = replacement;
  } else {
    position.index = Math.max(0, Math.min(position.index, values.length - 1));
  }
  if (values.length > 0 && !isUnmarked) {
    if (found < 0 && position.value !== "") {
      position.replaced += 1;
      position.held = HOLD_TICKS;
    }
    position.value = values[position.index];
  }

  useEffect(() => {
    if (position.held === 0) {
      return;
    }
    const timer = setInterval(() => {
      position.held -= 1;
      if (position.held <= 0) {
        clearInterval(timer);
      }
    }, HOLD_TICK_MS);
    return () => clearInterval(timer);
  }, [position, position.replaced]);

  const isBound = Boolean(bindings?.cursor);
  useEffect(() => {
    if (isBound && values.length > 0 && cursor !== position.value) {
      setCursor(position.value);
    }
  });

  useLatestInput(
    (input, key) => {
      if (values.length === 0) {
        return;
      }
      if (key.upArrow || key.downArrow) {
        const step = key.upArrow ? values.length - 1 : 1;
        position.index = (position.index + step) % values.length;
        position.value = values[position.index];
        if (isBound) {
          position.given = position.value;
          setCursor(position.value);
        }
        redraw();
      } else if (position.held > 0) {
        return;
      } else if (key.return) {
        setSelected(position.value);
        emit("change");
      } else if (!key.ctrl && !key.meta && exitKeys.codes.has(input)) {
        setSelected(position.value);
        exitKeys.exit(exitKeys.codes.get(input) ?? 0);
      }
    },
    { isActive },
  );

  const rows = layRows(sections, Math.min(MAX_SPACING, toWhole(spacing, 0)));
  const capacity = Math.max(MIN_HEIGHT, toWhole(height, Infinity));
  const isOverflowing = rows.length > capacity;
  const { start, end } = isOverflowing
    ? chooseWindow(rows, position.index, capacity, startRef.current)
    : { start: 0, end: rows.length };
  startRef.current = start;
  const hasAbove = start > 0;
  const hasBelow = end < rows.length;
  const spare = isOverflowing ? capacity - (end - start) - Number(hasAbove) - Number(hasBelow) : 0;
  const above = countEntries(rows.slice(0, start));
  const below = countEntries(rows.slice(end));

  return (
    <Box flexDirection="column">
      {hasAbove ? <Text dimColor>{above > 0 ? `  ↑ ${above}` : "  ↑"}</Text> : null}
      {rows.slice(start, end).map(({ key, entry, line, spans }) => {
        const highlighted = entry >= 0 && !isUnmarked && entry === position.index;
        const leading = highlighted && line === 0;
        const indent = entry >= 0;
        return (
          <Text key={key} wrap="truncate-end">
            {indent ? (
              <Text color={highlighted ? ACCENT : undefined} bold={highlighted}>
                {leading ? (isActive ? "❯ " : "› ") : "  "}
              </Text>
            ) : null}
            {spans.length === 0 ? " " : null}
            {spans.map((span, index) => (
              <Text
                key={index}
                color={span.color ?? (leading ? ACCENT : undefined)}
                bold={span.bold ?? undefined}
                dimColor={highlighted ? undefined : (span.dimColor ?? undefined)}
              >
                {span.text}
              </Text>
            ))}
          </Text>
        );
      })}
      {spare > 0 ? <Box height={spare} /> : null}
      {hasBelow ? <Text dimColor>{`  ↓ ${below}`}</Text> : null}
    </Box>
  );
}
