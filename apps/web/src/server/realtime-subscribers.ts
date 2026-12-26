export class RealtimeSubscribers<T> {
  private readonly channels = new Map<string, Set<(value: T) => void>>();

  subscribe(channel: string, listener: (value: T) => void): () => void {
    const listeners = this.channels.get(channel) ?? new Set<(value: T) => void>();
    listeners.add(listener);
    this.channels.set(channel, listeners);
    return () => {
      if (listeners.delete(listener) && listeners.size === 0) this.channels.delete(channel);
    };
  }

  publish(channel: string, value: T): void {
    const listeners = this.channels.get(channel);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(value);
      } catch {
        listeners.delete(listener);
      }
    }
    if (listeners.size === 0 && this.channels.get(channel) === listeners) {
      this.channels.delete(channel);
    }
  }
}
