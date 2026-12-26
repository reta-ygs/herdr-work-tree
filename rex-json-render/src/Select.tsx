import React, { useContext, useReducer, useRef } from "react";
import { Box, Text, useStdout } from "ink";
import { useBoundProp, useFocus, type ComponentRenderProps } from "@json-render/ink";
import { ExitKeysContext, useLatestInput } from "./keys.js";

interface Option {
  label: string;
  value: string;
}

interface SelectProps {
  options?: Option[];
  value?: string | null;
  label?: string | null;
}

const RESERVED_ROWS = 6;
const MIN_VISIBLE_OPTIONS = 3;

export function Select({
  element,
  emit,
  bindings,
}: ComponentRenderProps<SelectProps>): React.ReactElement {
  const { options: givenOptions, value, label } = element.props;
  const options = givenOptions ?? [];
  const { isActive } = useFocus();
  const { stdout } = useStdout();
  const exitKeys = useContext(ExitKeysContext);
  const [selected, setSelected] = useBoundProp<string>(value ?? "", bindings?.value);
  const cursorRef = useRef({ value: value ?? "", index: 0, selected });
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  const cursor = cursorRef.current;
  const wanted = cursor.selected === selected ? cursor.value : selected;
  const found = options.findIndex((option) => option.value === wanted);
  const index = found >= 0 ? found : Math.max(0, Math.min(cursor.index, options.length - 1));
  if (options.length > 0) {
    cursorRef.current = { value: options[index].value, index, selected };
  }

  useLatestInput(
    (input, key) => {
      if (options.length === 0) {
        return;
      }
      if (key.upArrow || key.downArrow) {
        const step = key.upArrow ? options.length - 1 : 1;
        const next = (cursorRef.current.index + step) % options.length;
        cursorRef.current = { ...cursorRef.current, value: options[next].value, index: next };
        redraw();
      } else if (key.return) {
        setSelected(cursorRef.current.value);
        emit("change");
      } else if (!key.ctrl && !key.meta && exitKeys.codes.has(input)) {
        setSelected(cursorRef.current.value);
        exitKeys.exit(exitKeys.codes.get(input) ?? 0);
      }
    },
    { isActive },
  );

  const capacity = Math.max(MIN_VISIBLE_OPTIONS, (stdout.rows || Infinity) - RESERVED_ROWS);
  const overflowing = options.length > capacity;
  const size = overflowing ? Math.max(1, capacity - 2) : options.length;
  const start = Math.max(0, Math.min(index - Math.floor(size / 2), options.length - size));
  const below = options.length - start - size;

  return (
    <Box flexDirection="column">
      {label ? (
        <Box marginBottom={1}>
          <Text bold>{label}:</Text>
        </Box>
      ) : null}
      {overflowing ? <Text dimColor>{start > 0 ? `  ↑ ${start}` : " "}</Text> : null}
      {options.slice(start, start + size).map((option, offset) => {
        const highlighted = start + offset === index;
        const chosen = option.value === selected;
        return (
          <Box key={option.value} gap={1}>
            <Text color={highlighted ? "cyan" : undefined}>{highlighted ? "❯" : " "}</Text>
            <Text color={chosen ? "green" : highlighted ? "cyan" : undefined} bold={chosen}>
              {option.label}
            </Text>
          </Box>
        );
      })}
      {overflowing ? <Text dimColor>{below > 0 ? `  ↓ ${below}` : " "}</Text> : null}
    </Box>
  );
}
