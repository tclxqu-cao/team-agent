import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { logGlobal } from '../helpers/log.mjs';

const runDefault = promisify(execFile);

/**
 * Trackpad system gestures:
 * - Space switching runs INSIDE the native helper (`switch-space` op, ~4ms),
 *   using SkyLight's managed-space switch on the current capture display only.
 * - Mission Control uses LaunchServices (`/usr/bin/open -a "Mission Control"`),
 *   which reliably toggles MC on macOS 26 where both synthetic hotkeys and
 *   NSWorkspace.open(URL) are ignored. It's a direct command exec, not a script.
 */
const pointOf = (bounds) => bounds
  ? { x: bounds.originX + bounds.width / 2, y: bounds.originY + bounds.height / 2 }
  : {};

export async function runTrackpadSystemGesture(input, platform = process.platform, helper = null, bounds = null, run = runDefault) {
  if (platform !== 'darwin' || input?.kind !== 'key' || typeof input.code !== 'string') return null;
  if (!input.code.startsWith('Gesture')) return null;
  if (input.action === 'up') return { ok: true, ignoredUp: true };
  if (input.code === 'GestureMissionControl') {
    await run('/usr/bin/open', ['-a', 'Mission Control']);
    logGlobal('info', 'remote-desktop', 'trackpad system gesture executed', { code: input.code });
    return { ok: true, gesture: 'mission-control' };
  }
  const ops = {
    GestureSpaceNext: (b) => ({ op: 'switch-space', next: true, ...pointOf(b) }),
    GestureSpacePrev: (b) => ({ op: 'switch-space', next: false, ...pointOf(b) }),
  };
  const build = ops[input.code];
  if (!build) return { ok: false, error: `不支持的桌面手势 ${input.code}` };
  if (typeof helper?.request !== 'function') return { ok: false, error: '远控组件不可用' };
  try {
    const result = await helper.request(build(bounds));
    logGlobal('info', 'remote-desktop', 'trackpad system gesture executed', { code: input.code, space: result?.space, previous: result?.previous, ok: result?.ok, error: result?.error ?? null });
    return { ok: true, gesture: input.code, detail: result ?? '' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logGlobal('info', 'remote-desktop', 'trackpad system gesture failed', { code: input.code, message });
    return { ok: false, gesture: input.code, error: message };
  }
}
