import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from '@agent/core';
import { randomUUID } from "node:crypto";

const STORYBOARD_WIDGET_TYPE = "storyboard_workbench";
const MARKDOWN_WIDGET_TYPE = "markdown";
const IMAGE_LINK_HINT = "For an image preview, link the saved image file in your assistant reply.";

export class ShowWidgetTool implements ITool {
  readonly name = "show_widget";
  readonly description =
    "Request a custom UI card in the chat. " +
    `AgentRoam supports ${STORYBOARD_WIDGET_TYPE} and ${MARKDOWN_WIDGET_TYPE} cards. For ${MARKDOWN_WIDGET_TYPE}, pass the Markdown string as data.content. Other types show raw JSON. ` +
    `${IMAGE_LINK_HINT} Use update_id to update an existing card.`;
  readonly schema = z.object({
    widget_type: z.string().describe(`Card type identifier, e.g. '${STORYBOARD_WIDGET_TYPE}'`),
    data: z.record(z.unknown()).describe("Structured data for the card to render"),
    update_id: z.string().optional().describe("ID of existing widget to update (omit to create new)"),
  });
  readonly parameters = this.schemaToParams();

  private schemaToParams(): Record<string, unknown> {
    const shape = (this.schema as z.ZodObject<z.ZodRawShape>).shape;
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(shape)) {
      const def = (val as z.ZodTypeAny)._def;
      const desc = def.description ?? "";
      const inner = def.innerType ?? val;
      const typeName: string = inner._def?.typeName ?? def.typeName ?? "";
      let type = "string";
      if (typeName === "ZodNumber") type = "number";
      else if (typeName === "ZodBoolean") type = "boolean";
      else if (typeName === "ZodRecord") type = "object";
      props[key] = { type, description: desc };
    }
    return {
      type: "object",
      properties: props,
      required: ["widget_type", "data"],
    };
  }

  async execute(
    params: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return {
        toolCallId: "",
        content: `Invalid parameters: ${parsed.error.message}`,
        isError: true,
      };
    }

    const widgetId = parsed.data.update_id ?? `w-${randomUUID().slice(0, 8)}`;
    const widgetType = parsed.data.widget_type;
    const data = parsed.data.data;

    const request = `Widget requested: ${JSON.stringify({ widgetId, widgetType })}`;
    const hasRenderer = widgetType === STORYBOARD_WIDGET_TYPE
      || (widgetType === MARKDOWN_WIDGET_TYPE && typeof data.content === "string");
    return {
      toolCallId: "",
      content: hasRenderer
        ? request
        : `${request}\nAgentRoam shows this widget type as raw JSON. ${IMAGE_LINK_HINT}`,
      metadata: { showWidget: { widgetId, widgetType, data } },
    };
  }
}
