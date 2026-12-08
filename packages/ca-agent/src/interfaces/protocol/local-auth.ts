import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function readAccessToken(directory: string): Promise<string> {
  return (await readFile(join(directory, "local-access"), "utf8")).trim();
}

export async function createAccessToken(directory: string): Promise<string> {
  const token = randomBytes(32).toString("hex");
  try {
    await writeFile(join(directory, "local-access"), token, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return readAccessToken(directory);
  }
  return token;
}

export function authorizeLocalRequest(header: string | undefined, token: string): boolean {
  const supplied = Buffer.from(header ?? "");
  const expected = Buffer.from("Bearer " + token);
  return !!token && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
