/** Some providers return a tool invocation as ordinary text even with tools disabled. */
export function isUsableCompactionSummary(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  const text = value.trim().replace(/^\x60{3}(?:xml|json|html)?\s*/i, "");
  return !/<(?:[｜|]DSML[｜|])?(?:dots_function_call|function_calls?|tool_calls?|invoke|function)(?:\s|=|>|$)/i.test(text)
    && !(/^[\[{]/.test(text) && /"name"\s*:/.test(text) && /"arguments"\s*:/.test(text))
    && !/^[\[{]\s*\{?\s*"(?:tool_calls?|function_call)"\s*:/i.test(text)
    && !/"type"\s*:\s*"(?:function_call|tool_call)"/i.test(text);
}
