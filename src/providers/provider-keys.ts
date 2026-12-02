import type { SecretBox } from "../crypto/secret-box.ts";
import type { PinnedHost } from "../net/pinned-host.ts";

/** Keys shorter than this show no hint, so the hint never gives away much of the key. */
const HINT_MIN_LENGTH = 12;

/** What an admin sees of a key: whether there is one, and its last four characters. */
export interface KeyView {
  hasKey: boolean;
  keyLast4: string | null;
}

/**
 * Seals provider API keys at rest (plan §6, The server's own secrets). Each key is bound to its
 * provider's table and id, so a sealed key copied into another row doesn't open. Keys are opened
 * only at the moment a request goes upstream.
 */
export class ProviderKeys {
  constructor(
    private readonly box: SecretBox,
    private readonly table: "ai-provider" | "transcription-provider",
  ) {}

  /** Seals `key` for the provider `id`. */
  seal(id: string, key: string): Promise<string> {
    return this.box.seal(key, this.context(id));
  }

  /** Opens the provider's sealed key, or returns `null` when it has none. */
  async open(id: string, sealed: string | null): Promise<string | null> {
    return sealed ? this.box.open(sealed, this.context(id)) : null;
  }

  /** Whether a key is set, and its last four characters when it's long enough to show them. */
  async view(id: string, sealed: string | null): Promise<KeyView> {
    const key = await this.open(id, sealed);
    return {
      hasKey: key !== null,
      keyLast4: key && key.length >= HINT_MIN_LENGTH ? key.slice(-4) : null,
    };
  }

  /** The sealing context for one provider. */
  private context(id: string): string {
    return `${this.table}:${id}`;
  }
}

/** The result of testing a provider's address and key. */
export interface ConnectionTest {
  ok: boolean;
  message: string;
}

/**
 * Tests a provider with a cheap authenticated GET (listing models or projects). Never follows
 * redirects, and says in plain words what went wrong.
 */
export async function testWithGet(
  host: PinnedHost,
  url: string,
  headers: Record<string, string>,
  name: string,
): Promise<ConnectionTest> {
  try {
    const response = await host.fetch(url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (response.ok)
      return { ok: true, message: `${name} accepted the address and key.` };
    if (response.status === 401 || response.status === 403)
      return {
        ok: false,
        message: `${name} refused the key. Check it, then save it again.`,
      };
    return {
      ok: false,
      message: `${name} answered with an error (HTTP ${response.status}). Check the address.`,
    };
  } catch {
    return {
      ok: false,
      message: `${name} couldn't be reached. Check the address and that the service is running.`,
    };
  }
}
