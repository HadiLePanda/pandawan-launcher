export function servicesRoutes({
  sendRead,
  status,
  SERVICES,
  start,
  invalidateCache,
  stop,
  forceStop,
}) {
  return {
    'GET /api/services': async (req, res, url) => {
      return sendRead(res, url, status);
    },
    'POST /api/service/start': async (req, res, url) => {
      const service = SERVICES.find((s) => s.id === url.searchParams.get('id'));
      if (!service) {
        res.writeHead(404).end('unknown service');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(start(service)));
      // Dropped on acceptance rather than on exit: a start takes seconds, and the
      // poll that follows would otherwise be answered from the pre-start state -
      // showing "not running" for a server that is up.
      invalidateCache('/api/services');
    },
    'POST /api/service/stop': async (req, res, url) => {
      const result = stop(url.searchParams.get('id'));
      res.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      // Same reason as start, in the other direction: the answer that goes stale is
      // "still running".
      invalidateCache('/api/services');
    },
    'POST /api/service/force-stop': async (req, res, url) => {
      const result = forceStop(url.searchParams.get('id'));
      res.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      // forceStop kills the listener directly, so nothing about `started` changes -
      // the port probe is the only thing that will report the difference.
      invalidateCache('/api/services');
    },
  };
}
