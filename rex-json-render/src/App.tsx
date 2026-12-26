import fs from "node:fs";
import path from "node:path";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdin } from "ink";
import { createStateStore, type Spec, type StateStore } from "@json-render/core";
import { JSONUIProvider, Renderer } from "@json-render/ink";
import { ExitKeysContext } from "./keys.js";
import { carryState, isCompatible } from "./reload.js";
import { EntryList } from "./EntryList.js";
import { Select } from "./Select.js";
import { parseSpecText } from "./spec.js";
import { Tabs } from "./Tabs.js";

export interface AppProps {
  initialSpec: Spec | null;
  initialError?: string | null;
  sourceLabel: string;
  watchPath?: string;
  stateOutPath?: string;
  showChrome?: boolean;
  exitAfterRender?: boolean;
  exitKeys?: ReadonlyMap<string, number>;
}

interface View {
  spec: Spec | null;
  store: StateStore;
  generation: number;
}

const registry = { EntryList, Select, Tabs };
const NO_KEYS: ReadonlyMap<string, number> = new Map();

function formatTime(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

export function App({
  initialSpec,
  initialError = null,
  sourceLabel,
  watchPath,
  stateOutPath,
  showChrome = true,
  exitAfterRender = false,
  exitKeys = NO_KEYS,
}: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { isRawModeSupported } = useStdin();
  const [view, setView] = useState<View>(() => ({
    spec: initialSpec,
    store: createStateStore(initialSpec?.state ?? {}),
    generation: 0,
  }));
  const viewRef = useRef(view);
  const { spec, store, generation } = view;
  const [error, setError] = useState<string | null>(initialError);
  const [updatedAt, setUpdatedAt] = useState<Date>(() => new Date());
  const [lastLog, setLastLog] = useState<string | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const writeStateOut = useCallback(() => {
    if (!stateOutPath) {
      return;
    }
    try {
      const snapshot = store.getSnapshot();
      fs.writeFileSync(stateOutPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    } catch {
    }
  }, [stateOutPath, store]);

  useEffect(() => {
    if (!stateOutPath) {
      return;
    }
    writeStateOut();
    return store.subscribe(() => {
      writeStateOut();
    });
  }, [stateOutPath, store, writeStateOut]);

  const reloadFromFile = useCallback(() => {
    if (!watchPath) {
      return;
    }
    try {
      const content = fs.readFileSync(watchPath, "utf8");
      const { spec: nextSpec } = parseSpecText(content);
      const { spec: currentSpec, store: currentStore, generation: current } = viewRef.current;
      const keep = currentSpec !== null && isCompatible(currentSpec, nextSpec);
      if (keep) {
        carryState(currentSpec, nextSpec, currentStore);
      }
      viewRef.current = {
        spec: nextSpec,
        store: keep ? currentStore : createStateStore(nextSpec.state ?? {}),
        generation: keep ? current : current + 1,
      };
      setView(viewRef.current);
      setError(null);
      setUpdatedAt(new Date());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setUpdatedAt(new Date());
    }
  }, [watchPath]);

  useEffect(() => {
    if (!watchPath) {
      return;
    }
    const targetDir = path.dirname(watchPath);
    const targetBase = path.basename(watchPath);

    const scheduleReload = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        reloadFromFile();
      }, 60);
    };

    let watcher: fs.FSWatcher | null = null;
    try {
      watcher = fs.watch(targetDir, (_eventType, filename) => {
        if (!filename || filename.toString() === targetBase) {
          scheduleReload();
        }
      });
      scheduleReload();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(`Watch failed for ${watchPath}: ${message}`);
    }

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      watcher?.close();
    };
  }, [watchPath, reloadFromFile]);

  useEffect(() => {
    if (!exitAfterRender) {
      return;
    }
    const t = setTimeout(() => {
      exit();
    }, 20);
    return () => clearTimeout(t);
  }, [exitAfterRender, exit]);

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") {
        exit();
        return;
      }
      if (key.ctrl && input === "r" && watchPath) {
        reloadFromFile();
      }
    },
    { isActive: Boolean(isRawModeSupported) },
  );

  const exitWith = useCallback(
    (code: number) => {
      process.exitCode = code;
      exit();
    },
    [exit],
  );
  const keys = useMemo(() => ({ codes: exitKeys, exit: exitWith }), [exitKeys, exitWith]);

  const handlers = useMemo(
    () => ({
      exit: (params: Record<string, unknown>) => {
        exitWith(typeof params.code === "number" ? params.code : 0);
      },
      log: (params: Record<string, unknown>) => {
        if (typeof params.message === "string") {
          setLastLog(params.message);
        }
      },
    }),
    [exitWith],
  );

  return (
    <Box flexDirection="column">
      {error ? (
        <Box
          borderStyle="round"
          borderColor="red"
          flexDirection="column"
          paddingX={1}
          marginBottom={1}
        >
          <Text bold color="red">
            Spec Error
          </Text>
          <Text color="red">{error}</Text>
        </Box>
      ) : null}

      {spec ? (
        <JSONUIProvider key={generation} store={store} handlers={handlers}>
          <ExitKeysContext.Provider value={keys}>
            <Renderer spec={spec} registry={registry} />
          </ExitKeysContext.Provider>
        </JSONUIProvider>
      ) : !error ? (
        <Text dimColor>Waiting for spec...</Text>
      ) : null}

      {showChrome ? (
        <Box
          marginTop={1}
          borderStyle="single"
          borderTop
          borderBottom={false}
          borderLeft={false}
          borderRight={false}
          borderColor="gray"
          justifyContent="space-between"
        >
          <Text dimColor>
            rex-json-render · {sourceLabel}
            {watchPath ? " (watch)" : ""}
            {lastLog ? ` · ${lastLog}` : ""}
          </Text>
          <Text dimColor>
            {formatTime(updatedAt)} · Tab: focus
            {watchPath ? " · Ctrl+R: reload" : ""} · Ctrl+C: quit
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
