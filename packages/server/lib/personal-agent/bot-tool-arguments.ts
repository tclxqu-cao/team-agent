import { TodoError } from "@agent/core";
import { z } from "zod";

function objectFields(schema: z.ZodTypeAny, input: unknown): string[] {
  if (schema instanceof z.ZodEffects) return objectFields(schema.innerType(), input);
  if (schema instanceof z.ZodDiscriminatedUnion && input && typeof input === "object") {
    const value = (input as Record<string, unknown>)[schema.discriminator];
    for (const [discriminator, option] of schema.optionsMap) {
      if (discriminator === value) return objectFields(option, input);
    }
  }
  return schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];
}

/** Report validation failures from the actual tool schema without copying input values. */
export function parseBotToolArguments<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input, {
    errorMap: (issue, context) => {
      if (issue.code === "unrecognized_keys") {
        const fields = objectFields(schema, input);
        return { message: "请移除未定义字段。允许的字段：" + (fields.join(", ") || "无") };
      }
      if (issue.code === "invalid_enum_value") {
        return { message: "允许的值：" + issue.options.join(", ") };
      }
      return { message: context.defaultError };
    },
  });
  if (result.success) return result.data;
  const details = result.error.issues.map(issue =>
    (issue.path.length ? issue.path.join(".") + ": " : "") + issue.message);
  throw new TodoError("INVALID_ARGUMENT", "Bot 工具参数校验失败：" + details.join("；"));
}
