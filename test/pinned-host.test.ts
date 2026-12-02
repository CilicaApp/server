import { afterAll, describe, expect, test } from "bun:test";
import { PinnedHost } from "../src/net/pinned-host.ts";
import { resolveHost } from "../src/net/private-address.ts";
import { UpstreamPolicy } from "../src/providers/upstream.ts";

// A local server that records the Host header of everything it receives
const hosts: string[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request, bun) {
    hosts.push(request.headers.get("host") ?? "");
    if (bun.upgrade(request)) return;
    return new Response("ok");
  },
  websocket: {
    open(ws) {
      ws.send("hello");
    },
    message() {},
  },
});
afterAll(() => server.stop(true));

/** A name that never resolves, so a request only arrives if it went to the pinned IP. */
const NAME = `provider.invalid:${server.port}`;

describe("pinned hosts", () => {
  test("requests go to the checked IP, keeping the host name in the Host header", async () => {
    const host = new PinnedHost(new URL(`http://${NAME}/v1`), "127.0.0.1");
    const response = await host.fetch(`http://${NAME}/v1/models`);
    expect(await response.text()).toBe("ok");
    expect(hosts.at(-1)).toBe(NAME);
  });

  test("WebSockets go to the checked IP too", async () => {
    const host = new PinnedHost(new URL(`ws://${NAME}/stream`), "127.0.0.1");
    const socket = host.webSocket(`ws://${NAME}/stream?model=x`);
    const first = await new Promise<string>((resolve, reject) => {
      socket.onmessage = (event) => resolve(String(event.data));
      socket.onerror = () => reject(new Error("socket failed"));
    });
    socket.close();
    expect(first).toBe("hello");
    expect(hosts.at(-1)).toBe(NAME);
  });

  test("a pinned address can't be pointed at another host, port or scheme", async () => {
    const host = new PinnedHost(new URL(`http://${NAME}/v1`), "127.0.0.1");
    expect(() => host.fetch("http://elsewhere.invalid/v1")).toThrow(
      "checked address",
    );
    expect(() => host.fetch(`https://${NAME}/v1`)).toThrow("checked address");
    expect(() => host.fetch("http://provider.invalid:1/v1")).toThrow(
      "checked address",
    );
  });

  test("the policy pins to the address its check looked at", async () => {
    // With private hosts refused, a public address is resolved and pinned
    const strict = new UpstreamPolicy(false);
    const checked = await strict.check("https://93.184.215.14/v1", "http");
    expect(checked.url.hostname).toBe("93.184.215.14");
    expect((await resolveHost(new URL("http://127.0.0.1:1/"))).reach).toBe(
      "private",
    );

    // A plain local address with private hosts allowed connects to that address
    const relaxed = new UpstreamPolicy(true);
    const local = await relaxed.check(
      `http://127.0.0.1:${server.port}/v1`,
      "http",
    );
    expect(
      await (await local.fetch(`http://127.0.0.1:${server.port}/v1/x`)).text(),
    ).toBe("ok");
  });
});
