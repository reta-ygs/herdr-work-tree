import { isDeepStrictEqual } from "node:util";
import type { Spec, StateStore } from "@json-render/core";

function collectBindings(value: unknown, found: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectBindings(item, found));
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if ((key === "$bindState" || key === "$bindItem") && typeof child === "string") {
      found.push(`${key}:${child}`);
    } else {
      collectBindings(child, found);
    }
  }
}

function interactiveElements(spec: Spec): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [id, element] of Object.entries(spec.elements)) {
    const bindings: string[] = [];
    collectBindings(element.props, bindings);
    if (bindings.length > 0) {
      result[id] = [element.type, ...bindings.sort()].join("\n");
    }
  }
  return result;
}

export function isCompatible(previous: Spec | null, next: Spec): boolean {
  return (
    previous !== null &&
    previous.root === next.root &&
    previous.elements[previous.root]?.type === next.elements[next.root]?.type &&
    isDeepStrictEqual(interactiveElements(previous), interactiveElements(next))
  );
}

function pointer(key: string): string {
  return `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

export function carryState(previous: Spec, next: Spec, store: StateStore): void {
  const before = previous.state ?? {};
  const after = next.state ?? {};
  const updates: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!isDeepStrictEqual(before[key], after[key])) {
      updates[pointer(key)] = after[key];
    }
  }
  if (Object.keys(updates).length > 0) {
    store.update(updates);
  }
}
