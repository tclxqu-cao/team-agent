import { ensureHostedCaConnection } from "../../../../lib/native-runtime/hosted-ca-runtime";
import { resumeCustomerQueues } from "../../../../lib/sessions/customer-goal-service";
import { resumeThreadGoals } from "../../../../lib/sessions/thread-goal-service";
import { NextResponse } from "next/server";
import { agentHost } from "../../agent-host";

export const dynamic = "force-dynamic";

/** Active model info for the web settings panel (key never exposed). */
export async function GET() {
  void ensureHostedCaConnection().catch(() => {});
  resumeCustomerQueues();
  resumeThreadGoals();
  return NextResponse.json({
    ...agentHost.getModelConfig(),
    buildId: agentHost.getWebAppBuildId(),
  }, {
    headers: { "cache-control": "no-store" },
  });
}
