import { NextResponse } from "next/server";
import { getNativeRuntimeService } from "../../../../lib/native-runtime/native-runtime-service";

export const dynamic = "force-dynamic";

export async function GET() {
  const native = await getNativeRuntimeService().health();
  const external = native.filter(runtime => runtime.agentType !== "customer-agent");
  const standalone = native.find(runtime => runtime.agentType === "customer-agent");
  const legacy = { agentType: "customer-agent", available: true, label: "Customer Agent",
    capabilities: { promptFileAttachments: true } };
  return NextResponse.json([
    process.env.AGENTROAM_CA_RUNTIME === "standalone" && standalone ? standalone : legacy,
    ...external,
  ]);
}
