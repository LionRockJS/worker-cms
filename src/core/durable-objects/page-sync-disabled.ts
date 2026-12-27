// Keep the existing binding and migrations valid across profile changes.
// Reject new requests and close any sockets left by the previous deployment.
export class PageSyncDO implements DurableObject {
  constructor(state: DurableObjectState) {
    for (const socket of state.getWebSockets()) socket.close(1001, 'Collaboration disabled');
  }

  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  }

  // Consume a pending session check without scheduling another one.
  async alarm(): Promise<void> {}
}
