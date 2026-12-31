// The webhook is a server-side SMS adapter and accepts the already generated code.
export function configuredPhoneSender(url = process.env.AGENTROAM_CLOUD_SMS_URL, token = process.env.AGENTROAM_CLOUD_SMS_TOKEN) {
  if (!url?.trim() || !token?.trim()) return undefined;
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error("AGENTROAM_CLOUD_SMS_URL must be an HTTPS endpoint");
  }
  return async body => {
    const response = await fetch(endpoint, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token.trim()}` },
      body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("SMS adapter rejected the request");
  };
}
