export function formatJsonCode(code: string): string | null {
  try {
    JSON.parse(code);
  } catch {
    return null;
  }

  // Keep the original tokens so large integers, escapes and duplicate keys survive formatting.
  const tokens = code.match(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g) ?? [];
  const formatted: string[] = [];
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    const previous = tokens[index - 1];
    const afterOpening = previous === "{" || previous === "[";
    const closing = token === "}" || token === "]";
    if (closing) depth--;
    const startsLine = closing ? !afterOpening : afterOpening || previous === ",";
    if (startsLine) {
      formatted.push("\n", "  ".repeat(depth));
    }
    formatted.push(token);
    if (token === ":") formatted.push(" ");
    if (token === "{" || token === "[") depth++;
  }
  return formatted.join("");
}
