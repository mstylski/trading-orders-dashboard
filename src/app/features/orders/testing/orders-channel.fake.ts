export class FakeOrdersChannelSocket {
  readonly listeners = new Map<string, (payload: unknown) => void>();
  connected = false;
  disconnected = false;
  on(event: string, listener: (payload: unknown) => void): this {
    this.listeners.set(event, listener);
    return this;
  }
  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }
  connect(): this {
    this.connected = true;
    return this;
  }
  disconnect(): this {
    this.disconnected = true;
    return this;
  }
  emit(event: string, payload?: unknown): void {
    this.listeners.get(event)?.(payload);
  }
}
