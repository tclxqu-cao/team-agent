import { NextResponse } from "next/server";
import { runtimeToolCatalog } from "../../../lib/tools/runtime-tool-catalog";

export async function GET() {
  return NextResponse.json(await runtimeToolCatalog());
}
