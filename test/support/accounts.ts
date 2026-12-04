/**
 * Sets up a signed-in account with encryption and one registered device, the way a real first
 * device would, for tests of features that need a device.
 */
import { SYSTEM } from "../../src/audit/audit-log.ts";
import type { createTestServer } from "../harness.ts";
import { uniqueEmail } from "../harness.ts";
import {
  b64,
  certifiedDevice,
  grant,
  random,
  type SigningKey,
  signingKey,
} from "./client-keys.ts";
import { registerPassword, signInWithPassword } from "./passwords.ts";

type TestServer = Awaited<ReturnType<typeof createTestServer>>;

/** A ready account: its token, device and personal space. */
export interface ReadyAccount {
  userId: string;
  email: string;
  password: string;
  token: string;
  deviceId: string;
  spaceId: string;
  /** The account signing key and this device's signing key, for signing what the API checks. */
  accountKey: SigningKey;
  deviceKey: SigningKey;
  /** Calls `/api/v1<path>` as this account's device. */
  api(path: string, init?: RequestInit & { json?: unknown }): Promise<Response>;
}

/** Provisions an account, signs in and sets up encryption from a first device. */
export async function readyAccount(
  server: TestServer,
  options: { email?: string } = {},
): Promise<ReadyAccount> {
  const { services, request } = server;
  const email = options.email ?? uniqueEmail();
  const password = "correct horse battery";
  const userId = (
    await services.accounts.provision(
      {
        email,
        name: "Device owner",
        password: (await registerPassword(request, password)).value,
      },
      SYSTEM,
    )
  ).id;
  const signIn = await signInWithPassword(request, email, password);
  const token = signIn.headers.get("set-auth-token")!;

  // First device sets up keys and the personal space
  const accountKey = await signingKey();
  const device = await certifiedDevice(userId, accountKey);
  const spaceId = Bun.randomUUIDv7();
  const api = async (
    path: string,
    init: RequestInit & { json?: unknown } = {},
  ) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("x-cilica-device", device.json.id);
    return request(`/api/v1${path}`, { ...init, headers });
  };
  const setup = await api("/keys", {
    method: "POST",
    json: {
      signPk: b64(accountKey.publicKey),
      encPk: b64(random(32)),
      recoveryWrap: b64(random(120)),
      device: device.json,
      personalSpace: {
        id: spaceId,
        grant: await grant(device.key, device.json.id, spaceId, 0, userId),
      },
    },
  });
  if (setup.status !== 201)
    throw new Error(`Key setup failed: ${setup.status}`);
  return {
    userId,
    email,
    password,
    token,
    deviceId: device.json.id,
    spaceId,
    accountKey,
    deviceKey: device.key,
    api,
  };
}
