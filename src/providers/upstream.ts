import { PinnedHost } from "../net/pinned-host.ts";
import { resolveHost } from "../net/private-address.ts";

/** Schemes a provider address may use: encrypted ones anywhere, plain ones only on private hosts. */
const SECURE = { http: "https:", ws: "wss:" } as const;
const PLAIN = { http: "http:", ws: "ws:" } as const;

/** Whether an address is called over HTTP (AI, file transcription) or as a WebSocket (streams). */
export type UpstreamTransport = keyof typeof SECURE;

/** Raised when a provider address isn't allowed. The message is written for the server's admin. */
export class UpstreamAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamAddressError";
  }
}

/**
 * Decides which provider addresses the server may call (plan §11, §15). Only admins set these
 * addresses, so they're trusted more than webhooks, but they're still checked when saved and again
 * on every call, since DNS can change:
 *
 * - Encrypted schemes (`https`, `wss`) are required for anything on the public internet.
 * - Hosts in private ranges (loopback, LAN, link-local) are allowed only while
 *   `CILICA_PROVIDERS_ALLOW_PRIVATE` is on, which it is by default because self-hosters commonly
 *   run Ollama or a transcription server next to Cilica. There, plain `http`/`ws` is accepted too.
 * - Addresses never carry credentials, a query or a fragment.
 *
 * Callers must also never follow redirects, so a provider can't bounce a request somewhere else,
 * and must make the call through the `PinnedHost` the check returns, so it goes to the address
 * that was checked rather than wherever a second DNS lookup points.
 */
export class UpstreamPolicy {
  constructor(private readonly allowPrivate: boolean) {}

  /**
   * Parses and checks an address, and returns it pinned to the IP the check resolved. Throws
   * `UpstreamAddressError` when it isn't allowed.
   */
  async check(
    address: string,
    transport: UpstreamTransport,
  ): Promise<PinnedHost> {
    // Well-formed, with nothing hidden in it
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      throw new UpstreamAddressError(
        "That provider address isn't a valid URL.",
      );
    }
    if (url.username || url.password || url.search || url.hash)
      throw new UpstreamAddressError(
        "Provider addresses can't include a user name, password, query or fragment.",
      );
    const secure = url.protocol === SECURE[transport];
    if (!secure && url.protocol !== PLAIN[transport])
      throw new UpstreamAddressError(
        `This provider's address must start with ${SECURE[transport]}//.`,
      );

    // Private hosts only when allowed; plain schemes only on private hosts (any address will do
    // for an encrypted one while private hosts are allowed, so there's nothing to pin)
    if (secure && this.allowPrivate) return new PinnedHost(url, null);
    const { reach, address: resolved } = await resolveHost(url);
    if (reach === "unresolved")
      throw new UpstreamAddressError(
        "That provider address doesn't resolve. Check the host name.",
      );
    if (reach === "private" && !this.allowPrivate)
      throw new UpstreamAddressError(
        "That address is on a private network. Set CILICA_PROVIDERS_ALLOW_PRIVATE=true to allow it.",
      );
    if (reach === "public" && !secure)
      throw new UpstreamAddressError(
        `Providers on the internet must use ${SECURE[transport]}//. Plain addresses are only for servers on this machine or a private network.`,
      );
    return new PinnedHost(url, resolved);
  }
}
