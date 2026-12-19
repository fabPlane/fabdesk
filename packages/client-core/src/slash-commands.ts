/**
 * Composer slash commands, expanded client-side into the message the agent receives.
 * `/shopping-list [text]` asks the agent to manage the project's fabplane shopping list.
 */
export type SlashCommand = { name: string; usage: string; hint: string };

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  {
    name: "parts",
    usage: "/parts [request]",
    hint: "Add off-board motors, displays, standoffs or screws to this project's BOM",
  },
  {
    name: "shopping-list",
    usage: "/shopping-list [request]",
    hint: "Manage this project's fabplane shopping list and inventory with the shopping tools",
  },
  {
    name: "finish-it",
    usage: "/finish-it",
    hint: "Let the agent finish schematic, place, route and verify without step-by-step prompts",
  },
];

function partsPrompt(request: string): string {
  return [
    "Manage this project's off-board parts in project.parts.json (motors, displays, standoffs, screws and similar hardware that is not placed on the PCB).",
    "Do not put off-board hardware in the electrical netlist. End with the updated BOM (board_export target='bom').",
    request
      ? `Request: ${request}`
      : "Request: identify the off-board hardware this project needs and update project.parts.json so the BOM lists it next to the board parts.",
  ].join("\n");
}

function shoppingListPrompt(request: string): string {
  return [
    "Manage this project's fabplane.com BOM shopping list and team inventory.",
    "Use shopping_list (actions: get, sync_bom, add, update, remove, destinations), inventory_search, and inventory_add, alongside board_export (target='bom') and project.parts.json when BOM changes are needed.",
    request
      ? `Request: ${request}`
      : "Request: show the current shopping list status and point out anything that needs a decision.",
  ].join("\n");
}

/** True when the composer should start Finish it instead of sending a chat turn. */
export function isFinishItCommand(text: string): boolean {
  return /^\/finish-it(?:\s.*)?$/.test(text.trim());
}

/** The expanded message for a slash command, or null when `text` is not one. */
export function expandSlashCommand(text: string): string | null {
  const m = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const rest = (m[2] ?? "").trim();
  switch (m[1]) {
    case "parts":
      return partsPrompt(rest);
    case "shopping-list":
      return shoppingListPrompt(rest);
    case "finish-it":
      return null;
    default:
      return null;
  }
}

/** Commands whose name starts with what the user typed after `/` (no argument yet). */
export function slashSuggestions(text: string): SlashCommand[] {
  const m = /^\/([a-z0-9-]*)$/.exec(text.trimStart());
  if (!m) return [];
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(m[1] ?? ""));
}
