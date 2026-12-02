import { isIP } from "node:net";

/** Options for a pinned WebSocket: the headers to send. */
export interface PinnedSocketOptions {
  headers?: Record<string, string>;
}

/**
 * A checked address and the IP its check resolved it to. Requests through it connect to that IP,
 * so DNS can't send them somewhere else between the check and the call (DNS rebinding). The
 * request keeps the original host in its `Host` header, and for `https` and `wss` the TLS server
 * name, so virtual hosting works and the certificate is still verified against the host name.
 *
 * Without an address (the host wasn't looked up, because any address is allowed), requests go to
 * the URL as it is.
 */
export class PinnedHost {
  constructor(
    /** The checked address. Requests must be to its host and port. */
    readonly url: URL,
    private readonly address: string | null,
  ) {}

  /** `fetch` to `target`, connected to the checked IP. */
  fetch(
    target: URL | string,
    init: BunFetchRequestInit = {},
  ): Promise<Response> {
    const route = this.route(target);
    const headers = new Headers(init.headers);
    if (route.host) headers.set("host", route.host);
    return fetch(route.url, {
      ...init,
      headers,
      ...(route.serverName
        ? { tls: { ...init.tls, serverName: route.serverName } }
        : {}),
    });
  }

  /** A WebSocket to `target`, connected to the checked IP. */
  webSocket(
    target: URL | string,
    options: PinnedSocketOptions = {},
  ): WebSocket {
    const route = this.route(target);
    return new WebSocket(route.url, {
      headers: {
        ...options.headers,
        ...(route.host ? { host: route.host } : {}),
      },
      ...(route.serverName ? { tls: { serverName: route.serverName } } : {}),
    });
  }

  /** Where to connect for `target`, and the host and TLS name to keep. */
  private route(target: URL | string): {
    url: string;
    host?: string;
    serverName?: string;
  } {
    // Only the checked host and port, so a pinned address can't be pointed elsewhere
    const url = new URL(target);
    if (url.host !== this.url.host || url.protocol !== this.url.protocol)
      throw new Error("That request isn't to the checked address.");
    if (!this.address) return { url: url.href };

    // Connect to the IP; say the name in the Host header and, over TLS, the server name
    const host = url.host;
    const named = isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0;
    url.hostname =
      isIP(this.address) === 6 ? `[${this.address}]` : this.address;
    const tls = url.protocol === "https:" || url.protocol === "wss:";
    return {
      url: url.href,
      host,
      serverName: tls && named ? this.url.hostname : undefined,
    };
  }
}
