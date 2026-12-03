/**
 * A real realtime listener for tests, wired the way `main.ts` does it, and a client that opens
 * sockets on it with a ticket and collects what arrives.
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { Connection } from "../../src/realtime/realtime.ts";
import {
  ClientFrameSchema,
  type ServerFrame,
  ServerFrameSchema,
} from "../../src/proto/cilica/sync/v1/sync_pb.ts";
import type { createTestServer } from "../harness.ts";
import { body } from "../harness.ts";

type TestServer = Awaited<ReturnType<typeof createTestServer>>;

/** Calls `/api/v1<path>` as someone: a device's `api`, or a link session's `call`. */
export type ApiCall = (
  path: string,
  init?: RequestInit & { json?: unknown },
) => Promise<Response> | Response;

/** Starts a listener on a free port that serves the app and upgrades `/api/v1/realtime`. */
export function startRealtime(server: TestServer) {
  const { services } = server;
  const listener = Bun.serve<Connection>({
    port: 0,
    websocket: services.realtime.handlers,
    fetch(request, bun) {
      if (new URL(request.url).pathname === "/api/v1/realtime")
        return services.realtime.upgrade(request, bun);
      return server.app.hono.fetch(request, bun);
    },
  });
  services.realtime.attach(listener);

  /** The socket address for a ticket. */
  const address = (ticket: string) =>
    `ws://localhost:${listener.port}/api/v1/realtime?ticket=${ticket}`;

  /** Opens a socket with a fresh ticket from `call` and collects the frames it receives. */
  async function connect(call: ApiCall) {
    const { ticket } = await body(
      await call("/realtime/ticket", { method: "POST" }),
    );
    const socket = new WebSocket(address(ticket));
    socket.binaryType = "arraybuffer";
    const frames: ServerFrame[] = [];
    let closed: number | null = null;
    socket.onmessage = (event) =>
      frames.push(
        fromBinary(
          ServerFrameSchema,
          new Uint8Array(event.data as ArrayBuffer),
        ),
      );
    socket.onclose = (event) => {
      closed = event.code;
    };
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    const send = (
      frame: Parameters<typeof create<typeof ClientFrameSchema>>[1],
    ) =>
      socket.send(
        toBinary(ClientFrameSchema, create(ClientFrameSchema, frame)),
      );
    const waitFor = async (match: (frame: ServerFrame) => boolean) => {
      for (let tries = 0; tries < 100; tries++) {
        const found = frames.find(match);
        if (found) return found;
        await Bun.sleep(20);
      }
      throw new Error("frame never arrived");
    };
    return { socket, frames, send, waitFor, closed: () => closed };
  }

  return {
    listener,
    address,
    connect,
    /** Stops the listener and drops its sockets. */
    stop: () => listener.stop(true),
  };
}
