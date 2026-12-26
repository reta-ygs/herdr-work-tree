import { createContext } from "react";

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
