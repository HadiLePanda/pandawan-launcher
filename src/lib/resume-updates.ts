const AWAY_MS = 5 * 60_000;

export function checkOnReturn(target: Window, refresh: () => Promise<void>) {
  let awaySince: number | undefined;
  let busy = false;
  const leave = () => {
    awaySince ??= Date.now();
  };
  const resume = async () => {
    if (target.document.hidden || awaySince === undefined) return;
    const elapsed = Date.now() - awaySince;
    awaySince = undefined;
    if (busy || elapsed < AWAY_MS) return;
    busy = true;
    try {
      await refresh();
    } finally {
      busy = false;
    }
  };
  const visibility = () => (target.document.hidden ? leave() : void resume());
  const controller = new AbortController();
  const options = { signal: controller.signal };
  target.addEventListener('blur', leave, options);
  target.addEventListener('focus', resume, options);
  target.document.addEventListener('visibilitychange', visibility, options);
  return () => controller.abort();
}
