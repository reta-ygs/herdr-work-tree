import React from "react";
import { Box, Text } from "ink";
import { useBoundProp, useFocus, type ComponentRenderProps } from "@json-render/ink";
import { useLatestInput } from "./keys.js";

interface Tab {
  label: string;
  value: string;
  icon?: string | null;
}

interface TabsProps {
  tabs?: Tab[];
  value?: string | null;
  color?: string | null;
}

export function Tabs({
  element,
  emit,
  bindings,
  children,
}: ComponentRenderProps<TabsProps>): React.ReactElement {
  const { tabs: given, value, color } = element.props;
  const tabs = given ?? [];
  const { isActive } = useFocus();
  const [current, setCurrent] = useBoundProp<string>(value ?? tabs[0]?.value ?? "", bindings?.value);

  useLatestInput(
    (_input, key) => {
      if (tabs.length === 0 || (!key.leftArrow && !key.rightArrow)) {
        return;
      }
      const index = Math.max(0, tabs.findIndex((tab) => tab.value === current));
      const step = key.leftArrow ? tabs.length - 1 : 1;
      setCurrent(tabs[(index + step) % tabs.length].value);
      emit("change");
    },
    { isActive },
  );

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        {tabs.map((tab, index) => {
          const chosen = tab.value === current;
          const label = `${tab.icon ? `${tab.icon} ` : ""}${tab.label}`;
          return (
            <Text key={tab.value}>
              {index > 0 ? " " : ""}
              <Text color={chosen ? (color ?? "cyan") : undefined} bold={chosen} dimColor={!chosen}>
                {chosen ? `[${label}]` : ` ${label} `}
              </Text>
            </Text>
          );
        })}
      </Text>
      {children}
    </Box>
  );
}
