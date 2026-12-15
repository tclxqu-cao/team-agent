export const CHROME_HUB_SITES = ["chatgpt", "gemini", "grok"] as const;
export type ChromeHubSite = (typeof CHROME_HUB_SITES)[number];
export const CHROME_HUB_ORIGINS: Record<ChromeHubSite, string> = {
  chatgpt: "https://chatgpt.com", gemini: "https://gemini.google.com", grok: "https://grok.com",
};
export function isChromeHubSite(value: string): value is ChromeHubSite {
  return CHROME_HUB_SITES.includes(value as ChromeHubSite);
}
