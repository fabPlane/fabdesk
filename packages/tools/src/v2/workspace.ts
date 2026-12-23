/**
 * Fabdesk v2 workspace & collaboration domain tools:
 * - `board_comments`: consolidated pinned comments (`list`, `pin`, `answer`, `resolve`) + NOTES.md summary
 * - `board_connections`: consolidated multi-board part links (`list`, `suggest`, `review`, `add`, `remove`, `set_pins`)
 * - `shopping_list`: consolidated fabplane.com BOM cart (`get`, `sync_bom`, `add`, `update`, `remove`, `destinations`)
 *   paired with `inventory_search` and `inventory_add`
 *
 * Loaded via `?domains=comments,connections,shopping` (or automatically for interactive Desktop
 * runs when relevant to the project/prompt) so headless PCB sessions stay lean at 20 tools.
 */
import { z } from "zod/v4";
import {
  BomSyncOptions,
  CommentArea,
  CommentStatus,
  CommentView,
  PART_LINKS_FILE,
  PartEndpoint,
  PartPinPair,
} from "@fabdesk/protocol";
import { defineTool, mutationInputObject, ToolError, type ToolDef } from "../registry";
import { comment_answer, comment_list, comment_pin, comment_resolve } from "../tools/comments";
import {
  board_list,
  connection_add,
  connection_list,
  connection_remove,
  connection_review,
  connection_set_pins,
  connection_suggest,
} from "../tools/board-workspace";
import {
  inventory_add,
  inventory_search,
  shopping_list_add,
  shopping_list_destinations,
  shopping_list_get,
  shopping_list_remove,
  shopping_list_sync_bom,
  shopping_list_update,
} from "../tools/shopping";

const ShoppingItemFields = {
  kind: z.enum(["pcb", "part", "other"]).optional(),
  mpn: z.string().max(200).optional(),
  manufacturer: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  value: z.string().max(200).optional(),
  footprint: z.string().max(300).optional(),
  refs: z.array(z.string()).max(500).optional(),
  destination: z.string().optional(),
  sku: z.string().max(200).optional(),
  url: z.string().max(2000).optional(),
  unitPrice: z.number().min(0).optional(),
  currency: z.string().length(3).optional(),
  status: z.enum(["needed", "ordered", "received"]).optional(),
  notes: z.string().max(4000).optional(),
};

export const board_comments = defineTool({
  name: "board_comments",
  boardScoped: true,
  toolset: "core",
  title: "List, pin, answer, or resolve board comments",
  description:
    "Manage pinned board comments in comments.json (and view NOTES.md excerpt). action='list' lists pins (optional view/status filter); 'pin' adds a pin at a ref/net/area/coordinate; 'answer' writes an answer onto a pin by id; 'resolve' marks a pin resolved or reopens it.",
  inputSchema: {
    action: z.enum(["list", "pin", "answer", "resolve"]).default("list"),
    id: z.string().min(1).optional().describe("Comment id (required for answer/resolve)."),
    view: CommentView.optional().describe("Drawing view (filter for list; required for pin)."),
    status: CommentStatus.optional().describe("Comment status filter (list) or target status (answer/resolve)."),
    question: z.string().min(1).max(4000).optional().describe("Question or note to pin (required for pin)."),
    answer: z.string().min(1).max(20_000).optional().describe("Answer grounded in design inspection (required for answer)."),
    answeredBy: z.string().min(1).max(80).optional(),
    author: z.string().min(1).max(80).optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    xMm: z.number().finite().optional(),
    yMm: z.number().finite().optional(),
    ref: z.string().min(1).max(80).optional(),
    pin: z.string().min(1).max(40).optional(),
    pad: z.string().min(1).max(40).optional(),
    net: z.string().min(1).max(120).optional(),
    area: CommentArea.optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async (args, ctx) => {
    if (args.action === "list") {
      return comment_list.handler(
        {
          ...(args.view ? { view: args.view } : {}),
          ...(args.status ? { status: args.status } : {}),
        },
        ctx,
      );
    }
    if (args.action === "pin") {
      if (!args.question || !args.view) {
        throw new ToolError("action='pin' requires question and view.", "invalid_args");
      }
      return comment_pin.handler(
        {
          question: args.question,
          view: args.view,
          ...(args.x !== undefined ? { x: args.x } : {}),
          ...(args.y !== undefined ? { y: args.y } : {}),
          ...(args.xMm !== undefined ? { xMm: args.xMm } : {}),
          ...(args.yMm !== undefined ? { yMm: args.yMm } : {}),
          ...(args.ref ? { ref: args.ref } : {}),
          ...(args.pin ? { pin: args.pin } : {}),
          ...(args.pad ? { pad: args.pad } : {}),
          ...(args.net ? { net: args.net } : {}),
          ...(args.area ? { area: args.area } : {}),
          ...(args.author ? { author: args.author } : {}),
        },
        ctx,
      );
    }
    if (args.action === "answer") {
      if (!args.id || !args.answer) {
        throw new ToolError("action='answer' requires id and answer.", "invalid_args");
      }
      return comment_answer.handler(
        {
          id: args.id,
          answer: args.answer,
          ...(args.status ? { status: args.status } : {}),
          ...(args.answeredBy ? { answeredBy: args.answeredBy } : {}),
        },
        ctx,
      );
    }
    if (!args.id) {
      throw new ToolError("action='resolve' requires id.", "invalid_args");
    }
    const targetStatus = args.status === "open" ? "open" : "resolved";
    return comment_resolve.handler({ id: args.id, status: targetStatus }, ctx);
  },
});

export const board_connections = defineTool({
  name: "board_connections",
  toolset: "core",
  title: "Inspect and manage multi-board part connections",
  description: `List project boards and manage inter-board part links in ${PART_LINKS_FILE}. action='boards' lists project boards; 'list' lists declared/saved links and pin-net checks; 'suggest' suggests links between boardA and boardB by shared net names; 'add' links endpoints a and b; 'set_pins' replaces a link's pin map; 'review' marks a link reviewed; 'remove' deletes a link.`,
  inputSchema: {
    action: z.enum(["list", "boards", "suggest", "add", "set_pins", "review", "remove"]).default("list"),
    id: z.string().min(1).max(40).optional().describe("Link id (for set_pins, review, remove)."),
    a: PartEndpoint.optional().describe("First endpoint { boardPath, ref } (for add)."),
    b: PartEndpoint.optional().describe("Second endpoint { boardPath, ref } (for add)."),
    name: z.string().trim().max(160).optional(),
    note: z.string().trim().max(2000).optional(),
    pins: z.array(PartPinPair).max(2000).optional(),
    boardA: z.string().min(1).max(500).optional().describe("First board .kicad_pcb path (for suggest)."),
    boardB: z.string().min(1).max(500).optional().describe("Second board .kicad_pcb path (for suggest)."),
    limit: z.number().int().min(1).default(12).describe("Max suggestions (clamped to 50)."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async (args, ctx) => {
    if (args.action === "boards") return board_list.handler({}, ctx);
    if (args.action === "list") return connection_list.handler({}, ctx);
    if (args.action === "suggest") {
      if (!args.boardA || !args.boardB) {
        throw new ToolError("action='suggest' requires boardA and boardB.", "invalid_args");
      }
      return connection_suggest.handler(
        { boardA: args.boardA, boardB: args.boardB, limit: Math.min(args.limit, 50) },
        ctx,
      );
    }
    if (args.action === "add") {
      if (!args.a || !args.b) {
        throw new ToolError("action='add' requires endpoints a and b.", "invalid_args");
      }
      return connection_add.handler(
        {
          a: args.a,
          b: args.b,
          ...(args.name ? { name: args.name } : {}),
          ...(args.note ? { note: args.note } : {}),
          ...(args.pins ? { pins: args.pins } : {}),
        },
        ctx,
      );
    }
    if (!args.id) {
      throw new ToolError(`action='${args.action}' requires id.`, "invalid_args");
    }
    if (args.action === "review") return connection_review.handler({ id: args.id }, ctx);
    if (args.action === "remove") return connection_remove.handler({ id: args.id }, ctx);
    return connection_set_pins.handler({ id: args.id, pins: args.pins ?? [] }, ctx);
  },
});

const ShoppingAddItem = mutationInputObject({
  ...ShoppingItemFields,
  quantity: z.number().int().min(0),
});

const CustomDestination = mutationInputObject({
  name: z.string().min(1).max(80),
  url: z.string().url(),
  kind: z.enum(["fab", "distributor", "manual"]).optional(),
  baseId: z.string().startsWith("builtin:").optional(),
});

export const shopping_list = defineTool({
  name: "shopping_list",
  toolset: "core",
  title: "Manage the project's fabplane.com shopping list",
  description:
    "Manage the project's fabplane.com BOM shopping list (requires fabplane sign-in). action='get' shows the cart grouped by destination; 'sync_bom' syncs the captured project BOM into the cart; 'add' appends items; 'update' edits a line by itemId; 'remove' deletes a line by itemId; 'destinations' lists (or creates) purchase destinations.",
  inputSchema: {
    action: z.enum(["get", "sync_bom", "add", "update", "remove", "destinations"]).default("get"),
    items: z.array(ShoppingAddItem).min(1).max(500).optional().describe("Items to add (for action='add')."),
    itemId: z.string().min(1).optional().describe("Item id (for update/remove)."),
    ...ShoppingItemFields,
    quantity: z.number().int().min(0).optional(),
    ...BomSyncOptions.shape,
    addDestination: CustomDestination.optional().describe("Custom destination to create (for action='destinations')."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async (args, ctx) => {
    if (args.action === "get") return shopping_list_get.handler({}, ctx);
    if (args.action === "destinations") {
      return shopping_list_destinations.handler(
        args.addDestination ? { add: args.addDestination } : {},
        ctx,
      );
    }
    if (args.action === "sync_bom") {
      const syncArgs = BomSyncOptions.parse({
        ...(args.variant ? { variant: args.variant } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
        ...(args.allowPartial !== undefined ? { allowPartial: args.allowPartial } : {}),
      });
      return shopping_list_sync_bom.handler(syncArgs, ctx);
    }
    if (args.action === "add") {
      if (!args.items?.length) {
        throw new ToolError("action='add' requires a non-empty items array.", "invalid_args");
      }
      return shopping_list_add.handler({ items: args.items }, ctx);
    }
    if (!args.itemId) {
      throw new ToolError(`action='${args.action}' requires itemId.`, "invalid_args");
    }
    if (args.action === "remove") {
      return shopping_list_remove.handler({ itemId: args.itemId }, ctx);
    }
    return shopping_list_update.handler(
      {
        itemId: args.itemId,
        ...(args.kind !== undefined ? { kind: args.kind } : {}),
        ...(args.mpn !== undefined ? { mpn: args.mpn } : {}),
        ...(args.manufacturer !== undefined ? { manufacturer: args.manufacturer } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.value !== undefined ? { value: args.value } : {}),
        ...(args.footprint !== undefined ? { footprint: args.footprint } : {}),
        ...(args.refs !== undefined ? { refs: args.refs } : {}),
        ...(args.destination !== undefined ? { destination: args.destination } : {}),
        ...(args.sku !== undefined ? { sku: args.sku } : {}),
        ...(args.url !== undefined ? { url: args.url } : {}),
        ...(args.unitPrice !== undefined ? { unitPrice: args.unitPrice } : {}),
        ...(args.currency !== undefined ? { currency: args.currency } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.notes !== undefined ? { notes: args.notes } : {}),
        ...(args.quantity !== undefined ? { quantity: args.quantity } : {}),
      },
      ctx,
    );
  },
});

function asCore(def: unknown): ToolDef {
  return { ...(def as ToolDef), toolset: "core" };
}

export const V2_COMMENTS_TOOLS: readonly ToolDef[] = [asCore(board_comments)];
export const V2_CONNECTIONS_TOOLS: readonly ToolDef[] = [asCore(board_connections)];
export const V2_SHOPPING_TOOLS: readonly ToolDef[] = [
  asCore(shopping_list),
  asCore(inventory_search),
  asCore(inventory_add),
];
