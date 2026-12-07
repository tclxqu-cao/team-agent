import { listCloudDevicesForRequest } from "../../../lib/cloud-device-access";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const devices = listCloudDevicesForRequest(request);
  if (!devices) {
    return Response.json({ error: { code: "UNAUTHENTICATED", message: "请先登录" } }, { status: 401 });
  }
  return Response.json({ devices });
}
