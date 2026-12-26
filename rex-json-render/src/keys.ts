import { createContext, useCallback, useRef } from "react";
import { useInput, type Key } from "ink";

export interface ExitKeys {
  codes: ReadonlyMap<string, number>;
  exit: (code: number) => void;
}

export const ExitKeysContext = createContext<ExitKeys>({ codes: new Map(), exit: () => {} });

export function parseExitKey(value: string | undefined): [string, number] {
  const [, key, code] = /^([a-z0-9])=([0-9]{1,3})$/.exec(value ?? "") ?? [];
  if (key === undefined || Number(code) > 255) {
    throw new Error("--key requires <letter or digit>=<exit code 0-255>");
  }
  return [key, Number(code)];
}

type KeyHandler = (input: string, key: Key) => void;

export function useLatestInput(handler: KeyHandler, options: { isActive: boolean }): void {
  const latest = useRef(handler);
  latest.current = handler;
  useInput(
    useCallback((input: string, key: Key) => latest.current(input, key), []),
    options,
  );
}
