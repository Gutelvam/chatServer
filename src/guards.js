// Last line of defence (C1): an error nobody caught is logged and the process keeps serving
// Kick, TikTok and Google chat. Only the error's name, code and stack frames are logged: never its
// message, which may carry a token or a URL with a secret.

/** "TypeError ERR_X\n    at …" without the message line. */
export function describeError(error) {
  if (!error || typeof error !== 'object') return `non-error ${typeof error}`;
  const code = error.code != null ? ` ${String(error.code).slice(0, 40)}` : '';
  const frames = String(error.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 6)
    .join('\n');
  return `${error.name ?? 'Error'}${code}${frames ? `\n${frames}` : ''}`;
}

/** Installs the handlers on `proc` (the real `process`, or a fake in tests). */
export function installCrashGuards(proc = process, log = console) {
  proc.on('uncaughtException', (error) => {
    log.error(`uncaught exception (kept running): ${describeError(error)}`);
  });
  proc.on('unhandledRejection', (error) => {
    log.error(`unhandled rejection (kept running): ${describeError(error)}`);
  });
}
