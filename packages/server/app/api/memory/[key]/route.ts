import { NextResponse } from "next/server";
import { businessCatalog, memoryScopeRef } from "../../../../lib/settings/business-catalog";
const memoryStore = businessCatalog().memory;

function scopesFrom(url: URL) {
  return [memoryScopeRef({
    scope: url.searchParams.get("scope") ?? undefined,
    scopeId: url.searchParams.get("scopeId") ?? undefined,
  })];
}

export async function GET(
  request: Request,
  { params }: { params: { key: string } },
) {
  try {
    const entry = await memoryStore.get(params.key, { scopes: scopesFrom(new URL(request.url)) });
    if (!entry) return NextResponse.json({ error: "Memory not found" }, { status: 404 });
    return NextResponse.json(entry);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid memory scope" }, { status: 400 });
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: { key: string } },
) {
  try {
    await memoryStore.delete(params.key, { scopes: scopesFrom(new URL(request.url)) });
    return NextResponse.json({ status: "deleted" });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid memory scope" }, { status: 400 });
  }
}
