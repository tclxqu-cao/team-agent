import { NextResponse } from "next/server";
import type { MemoryEntry, MemoryQueryOptions, MemoryType } from "@agent/core";

import { businessCatalog, memoryScopeRef } from "../../../lib/settings/business-catalog";
const memoryStore = businessCatalog().memory;

const TYPES: MemoryType[] = ["user", "feedback", "project", "reference"];

/**
 * `scope`/`scopeId` narrow the listing; omitting both keeps the historical
 * "every memory" behaviour so existing clients are unaffected.
 */
function queryOptions(url: URL): MemoryQueryOptions {
  const scope = url.searchParams.get("scope");
  const scopeId = url.searchParams.get("scopeId");
  const type = url.searchParams.get("type");

  const options: MemoryQueryOptions = {};
  if (scope !== null || scopeId !== null) {
    options.scopes = [memoryScopeRef({ scope: scope ?? undefined, scopeId: scopeId ?? undefined })];
  }
  if (type && TYPES.includes(type as MemoryType)) options.types = [type as MemoryType];
  return options;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const q = url.searchParams.get("q");
  let options: MemoryQueryOptions;
  try {
    options = queryOptions(url);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid memory scope" }, { status: 400 });
  }

  if (q) {
    const results = await memoryStore.search(q, options);
    return NextResponse.json(results);
  }

  const entries = await memoryStore.list(options);
  return NextResponse.json(entries);
}

export async function POST(request: Request) {
  try {
    const body = await request.json() as Partial<MemoryEntry> & { name?: string; content?: string };
    if (!body.name || !body.content) {
      return NextResponse.json(
        { error: "name and content are required" },
        { status: 400 },
      );
    }
    await memoryStore.set({
      name: body.name,
      content: body.content,
      description: body.description ?? "",
      type: body.type ?? "user",
      ...memoryScopeRef(body),
      tags: body.tags,
    });
    return NextResponse.json({ status: "saved" }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Save failed" },
      { status: 500 },
    );
  }
}
