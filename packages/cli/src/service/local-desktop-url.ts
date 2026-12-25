export function printLocalDesktopUrl(localUrl: string, log: (line: string) => void = console.log, platform: NodeJS.Platform = process.platform): void {
  log(`Local-only desktop authorization (open on this computer, not your phone): ${localUrl.replace(/\/$/, '')}/web`);
  log('Authorize again: agentroam desktop authorize. Browser fallback: open the local URL on this computer, pair, then go to Settings → General → Remote Desktop.');
  if (platform === 'win32') log('Turn on Desktop Live. Keep Windows signed in and unlocked; UAC secure desktop and administrator windows are not supported.');
  else log('Grant Screen Recording and Accessibility permissions when prompted, then turn on Desktop Live.');
}
