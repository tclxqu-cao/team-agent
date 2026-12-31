import { z } from "zod";

const finiteNumber = z.number().finite();
const coordinate = finiteNumber.nonnegative();
const revision = z.string().min(1).max(128);
const nodeId = z.string().min(1).max(256);
const button = z.enum(["left", "right", "middle"]).optional();

const observeActionSchema = z.object({ action: z.literal("observe") }).strict();
const pressActionSchema = z.object({
  action: z.literal("press"),
  revision,
  nodeId,
}).strict();
const nodeClickActionSchema = z.object({
  action: z.enum(["click", "double_click"]),
  revision,
  nodeId,
  button,
}).strict();
const coordinateClickActionSchema = z.object({
  action: z.enum(["click", "double_click"]),
  x: coordinate,
  y: coordinate,
  button,
}).strict();
const typeActionSchema = z.object({
  action: z.literal("type"),
  revision,
  nodeId,
  text: z.string().max(10_000),
  replace: z.boolean().optional(),
}).strict();
const keypressActionSchema = z.object({
  action: z.literal("keypress"),
  keys: z.array(z.string().min(1).max(64)).min(1).max(16),
}).strict();
const nodeScrollActionSchema = z.object({
  action: z.literal("scroll"),
  revision,
  nodeId,
  deltaX: finiteNumber.optional(),
  deltaY: finiteNumber,
}).strict();
const coordinateScrollActionSchema = z.object({
  action: z.literal("scroll"),
  x: coordinate,
  y: coordinate,
  deltaX: finiteNumber.optional(),
  deltaY: finiteNumber,
}).strict();
const moveActionSchema = z.object({
  action: z.literal("move"),
  x: coordinate,
  y: coordinate,
}).strict();
const dragActionSchema = z.object({
  action: z.literal("drag"),
  startX: coordinate,
  startY: coordinate,
  endX: coordinate,
  endY: coordinate,
  durationMs: z.number().int().min(0).max(5_000).optional(),
}).strict();
const waitActionSchema = z.object({
  action: z.literal("wait"),
  durationMs: z.number().int().min(0).max(5_000),
}).strict();
const screenshotActionSchema = z.object({ action: z.literal("screenshot") }).strict();

export const computerActionSchema = z.union([
  observeActionSchema,
  pressActionSchema,
  nodeClickActionSchema,
  coordinateClickActionSchema,
  typeActionSchema,
  keypressActionSchema,
  nodeScrollActionSchema,
  coordinateScrollActionSchema,
  moveActionSchema,
  dragActionSchema,
  waitActionSchema,
  screenshotActionSchema,
]);

export type ComputerAction = z.infer<typeof computerActionSchema>;

// Keep the relay strict. Accept unambiguous model formatting only at the tool boundary.
export const computerToolInputSchema = z.preprocess(input => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const args = { ...input } as Record<string, unknown>;
  if (args.action === "wait" && args.durationMs === undefined) args.durationMs = 500;
  for (const key of ["x", "y", "startX", "startY", "endX", "endY", "deltaX", "deltaY", "durationMs"]) {
    const value = args[key];
    if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value)) args[key] = Number(value);
  }
  return args;
}, computerActionSchema);

export function computerArgumentHint(args: Record<string, unknown>): string {
  switch (args.action) {
    case "scroll":
    case "click":
    case "double_click":
      return (args.action === "scroll" ? "Supply numeric deltaY and optional deltaX. " : "Optional button: left, right or middle. ")
        + "Use either revision + nodeId from observe OR x + y from screenshot without revision or nodeId. Never mix targets. Re-observe if needed.";
    case "type": return "Supply text, revision and nodeId of the editable field from observe. Optional replace is boolean.";
    case "press": return "Use revision + nodeId for an AX button. For a keyboard key use action=keypress with keys only.";
    case "keypress": return 'Use only {"action":"keypress","keys":["Enter"]} or another key combination. Omit revision and nodeId.';
    case "wait": return "Use durationMs as an integer from 0 to 5000.";
    case "observe":
    case "screenshot": return "Send only the action field.";
    case "move": return "Use only action, x and y from a fresh screenshot.";
    case "drag": return "Use startX, startY, endX, endY from a fresh screenshot and optional durationMs (0 to 5000).";
    default: return 'Send a single JSON object with a plain action name and separate fields, without markup. Example: {"action":"observe"}.';
  }
}

export const MUTATING_COMPUTER_ACTIONS = new Set<ComputerAction["action"]>([
  "press",
  "click",
  "double_click",
  "type",
  "keypress",
  "scroll",
  "move",
  "drag",
]);

export function isMutatingComputerAction(action: ComputerAction): boolean {
  return MUTATING_COMPUTER_ACTIONS.has(action.action);
}
