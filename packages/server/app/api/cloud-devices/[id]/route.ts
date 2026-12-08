import { cloudAccountUserId } from "../../../../lib/cloud-device-access";
import { accountCloudDevices } from "../../../../lib/cloud-device-runtime";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: { id: string } }) {
  const userId = cloudAccountUserId(request);
  if (!userId) return Response.json({ error: { message: "请先登录" } }, { status: 401 });
  const device = accountCloudDevices(userId).find(candidate => candidate.id === params.id);
  if (!device) return Response.json({ error: { message: "设备不存在" } }, { status: 404 });
  return Response.json({ catalog: device.catalog }, { headers: { "cache-control": "private, no-store" } });
}
