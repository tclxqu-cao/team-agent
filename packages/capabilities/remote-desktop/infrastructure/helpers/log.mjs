// The gateway owns log destinations and installs its logger before creating the remote service.
export let logGlobal = () => {};
export function setRemoteDesktopLogger(logger) {
  logGlobal = logger;
}
