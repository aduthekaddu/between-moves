export function realtimeStream(
  signal: AbortSignal,
  subscribe: (send: (message: string) => void, close: () => void) => () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let cleanup: () => void;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal.aborted) {
        controller.close();
        return;
      }
      let closed = false;
      const close = () => {
        if (closed) return;
        cleanup();
        controller.close();
      };
      const send = (message: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(message));
        } catch {
          cleanup();
        }
      };
      const unsubscribe = subscribe(send, close);
      const heartbeat = setInterval(() => send(': heartbeat\n\n'), 30_000);
      cleanup = () => {
        if (closed) return;
        closed = true;
        signal.removeEventListener('abort', close);
        clearInterval(heartbeat);
        unsubscribe();
      };
      signal.addEventListener('abort', close, { once: true });
      send(': attached\n\n');
    },
    cancel() {
      cleanup();
    },
  });
}
