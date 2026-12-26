import { defineCatalog } from "@json-render/core";
import {
  standardActionDefinitions,
  standardComponentDefinitions,
} from "@json-render/ink/catalog";
import { schema } from "@json-render/ink/schema";
import { z } from "zod";

const spans = z.array(
  z.object({
    text: z.string(),
    color: z.string().nullish(),
    bold: z.boolean().nullish(),
    dimColor: z.boolean().nullish(),
  }),
);

export const MAX_SPACING = 10;

export const componentDefinitions = {
  ...standardComponentDefinitions,
  EntryList: {
    props: z.object({
      sections: z.array(
        z.object({
          title: spans.nullish(),
          entries: z.array(z.object({ value: z.string(), lines: z.array(spans) })),
        }),
      ),
      value: z.string().nullable(),
      cursor: z.string().nullable(),
      height: z.number().int().positive().nullable(),
      spacing: z.number().int().min(0).max(MAX_SPACING).nullable(),
      active: z.boolean().nullable(),
      fallback: z.string().nullable(),
    }),
    events: ["change"],
    slots: [],
    description:
      "Scrolling selection list for entries of one or more styled lines, grouped in titled sections. Navigate with up/down, choose with Enter. Bind value with $bindState to receive the chosen entry. Bind cursor with $bindState to follow the highlighted entry, for example to show its details beside the list. height limits the rows, spacing adds up to 10 blank rows between sections, both as integers, active: false shows the list without reacting to keys. When the highlighted entry disappears, the entry at the same position is highlighted, or the one named by fallback.",
    example: {
      sections: [
        {
          title: [{ text: "Failed", color: "red", bold: true }],
          entries: [{ value: "build", lines: [[{ text: "Build", bold: true }], [{ text: "2 errors", dimColor: true }]] }],
        },
      ],
      height: 10,
    },
  },
};

export const catalog = defineCatalog(schema, {
  components: componentDefinitions,
  actions: standardActionDefinitions,
});

export function getCatalogPrompt(): string {
  return catalog.prompt();
}
