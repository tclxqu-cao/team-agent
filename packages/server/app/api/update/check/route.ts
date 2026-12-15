import { NextResponse } from "next/server";
import { getUpdateService } from "../../../../lib/updates/update-service";
import { isSharedRequestOrigin } from "../../../../lib/settings/shared-write-request";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (isCrossSite(request)) return NextResponse.json({ error: "cross-site update request rejected" }, { status: 403 });
  const service = getUpdateService();
  service.requestCheck();
  return NextResponse.json(await service.status(), { status: 202, headers: { "cache-control": "no-store" } });
}

const NATIVE_SHELL_ORIGINS = new Set(["capacitor://localhost", "ionic://localhost"]);
function isCrossSite(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin && NATIVE_SHELL_ORIGINS.has(origin)) return false;
  if (request.headers.get("sec-fetch-site") === "cross-site") return true;
  return !isSharedRequestOrigin(request);
}
