import { readFileSync } from "node:fs";

// Bun inlines these at build time so the standalone service stays a single file.
export function readArtwork(file) {
  return readFileSync(new URL(file, import.meta.url), "base64");
}
