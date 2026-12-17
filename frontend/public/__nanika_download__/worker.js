// This service worker only serves one-use attachment URLs under its own scope.
// No vault credentials, storage APIs or network connections are involved.
const pending = new Map();
self.addEventListener('message', (event) => {
  const port = event.ports[0];
  const { id, name } = event.data ?? {};
  if (
    !port ||
    !event.source?.url ||
    new URL(event.source.url).origin !== self.location.origin ||
    typeof name !== 'string' ||
    typeof id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    pending.has(id)
  )
    return;
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  event.waitUntil(done);
  const timer = setTimeout(cancel, 30000);
  function cancel() {
    pending.delete(id);
    clearTimeout(timer);
    port.postMessage('cancel');
    port.close();
    finish();
  }
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16),
  );
  pending.set(id, () => {
    pending.delete(id);
    clearTimeout(timer);
    let complete;
    const finished = new Promise((resolve) => {
      complete = resolve;
    });
    finish();
    let closed = false,
      requested = false;
    let idle;
    function stop(message) {
      if (closed) return;
      closed = true;
      clearTimeout(idle);
      port.postMessage(message);
      port.close();
      complete();
    }
    const stream = new ReadableStream({
      start(controller) {
        const fail = () => {
          if (closed) return;
          controller.error(new Error('Interrupted download'));
          stop('cancel');
        };
        port.onmessageerror = fail;
        port.onmessage = ({ data }) => {
          if (closed) return;
          clearTimeout(idle);
          idle = setTimeout(fail, 600000);
          if (data === 'close') {
            controller.close();
            stop('closed');
          } else if (requested && data instanceof ArrayBuffer) {
            requested = false;
            controller.enqueue(new Uint8Array(data));
          } else fail();
        };
        idle = setTimeout(fail, 600000);
      },
      pull() {
        if (!requested && !closed) {
          requested = true;
          port.postMessage('pull');
        }
      },
      cancel() {
        stop('cancel');
      },
    });
    const response = new Response(stream, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encoded,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
      },
    });
    return { response, finished };
  });
  port.onmessage = cancel;
  port.postMessage('ready');
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.href.startsWith(self.registration.scope)) return;
  const id = url.href.slice(self.registration.scope.length);
  const start = pending.get(id);
  if (!start || event.request.method !== 'GET' || event.request.mode !== 'navigate') {
    event.respondWith(
      new Response(null, { status: 410, headers: { 'Cache-Control': 'no-store' } }),
    );
    return;
  }
  const { response, finished } = start();
  event.respondWith(response);
  event.waitUntil(finished);
});
