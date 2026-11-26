import type { Server, ServerWebSocket } from "bun";
import type { Connection, Realtime } from "../realtime/realtime.ts";
import type {
  TranscriptionConnection,
  TranscriptionRelay,
} from "../transcription/relay.ts";

/** Per-socket data on the shared listener; `kind` says which service owns the socket. */
export type SocketData = Connection | TranscriptionConnection;

/** WebSocket paths, by the service that serves them. */
export const SOCKET_PATHS = {
  realtime: "/api/v1/realtime",
  transcription: "/api/v1/transcribe/stream",
} as const;

/**
 * Routes WebSocket upgrades and socket events on the one listener `Bun.serve` gives each node.
 * Realtime and the transcription relay each keep their own handlers; this only picks between them
 * by path when upgrading and by `kind` afterwards.
 */
export class SocketRouter {
  constructor(
    private readonly realtime: Realtime,
    private readonly transcription: TranscriptionRelay,
  ) {}

  /**
   * Upgrades a request bound for a socket path. Returns `null` when the path isn't a socket path,
   * so the caller serves it as plain HTTP.
   */
  upgrade(
    request: Request,
    server: Server<SocketData>,
  ): Response | undefined | Promise<Response | undefined> | null {
    const { pathname } = new URL(request.url);
    if (pathname === SOCKET_PATHS.realtime)
      return this.realtime.upgrade(request, server as Server<Connection>);
    if (pathname === SOCKET_PATHS.transcription)
      return this.transcription.upgrade(request, server as Server<unknown>);
    return null;
  }

  /** Attaches the node's listener, which realtime publishes through. */
  attach(server: Server<SocketData>): void {
    this.realtime.attach(server as Server<Connection>);
  }

  /** The handler object for `Bun.serve({ websocket })`. Server-wide settings follow realtime's. */
  get handlers() {
    const realtime = this.realtime.handlers;
    const transcription = this.transcription.handlers;
    return {
      ...realtime,
      open: (ws: ServerWebSocket<SocketData>) =>
        ws.data.kind === "realtime"
          ? realtime.open(ws as ServerWebSocket<Connection>)
          : transcription.open(ws as ServerWebSocket<TranscriptionConnection>),
      message: (ws: ServerWebSocket<SocketData>, message: string | Buffer) =>
        ws.data.kind === "realtime"
          ? realtime.message(ws as ServerWebSocket<Connection>, message)
          : transcription.message(
              ws as ServerWebSocket<TranscriptionConnection>,
              message,
            ),
      close: (ws: ServerWebSocket<SocketData>) =>
        ws.data.kind === "realtime"
          ? realtime.close(ws as ServerWebSocket<Connection>)
          : transcription.close(ws as ServerWebSocket<TranscriptionConnection>),
    };
  }

  /** Hands every socket off before the node stops. */
  async drain(): Promise<void> {
    await this.transcription.drain();
    await this.realtime.drain();
  }
}
