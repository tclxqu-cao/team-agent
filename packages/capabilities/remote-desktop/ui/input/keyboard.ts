

export function modifierNames(event: React.KeyboardEvent): string[] {
  return [
    event.altKey ? "Alt" : "",
    event.ctrlKey ? "Control" : "",
    event.metaKey ? "Meta" : "",
    event.shiftKey ? "Shift" : "",
  ].filter(Boolean);
}
