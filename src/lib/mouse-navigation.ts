export function bindMouseNavigation(target: Window, back: () => void, forward: () => void) {
  function handle(event: MouseEvent) {
    if (event.button !== 3 && event.button !== 4) return;
    // Own the whole click so the webview cannot also navigate its browser history.
    event.preventDefault();
    if (event.type !== 'mousedown' || target.document.querySelector('[aria-modal="true"]')) return;
    if (event.button === 3) back();
    else forward();
  }

  const listeners = new AbortController();
  for (const type of ['mousedown', 'mouseup', 'auxclick'] as const) {
    target.addEventListener(type, handle, { capture: true, signal: listeners.signal });
  }
  return () => listeners.abort();
}
