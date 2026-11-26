import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { KIND } from "../src/crypto/envelope.ts";
import { linkSessionMessage, ROLE } from "../src/crypto/signatures.ts";
import type { Email } from "../src/email/mailer.ts";
import type { Connection } from "../src/realtime/realtime.ts";
import {
  ChangesSchema,
  ClientFrameSchema,
  PushRequestSchema,
  type ServerFrame,
  ServerFrameSchema,
} from "../src/proto/cilica/sync/v1/sync_pb.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import {
  b64,
  envelope,
  grant,
  guestCertificate,
  linkCertificate,
  random,
  rotationStatement,
  signingKey,
  type SigningKey,
} from "./support/client-keys.ts";

const server = await createTestServer();
const { services, request } = server;

// Emails are collected instead of sent
const sent: Email[] = [];
services.outbox.send = async (email: Email) => {
  sent.push(email);
};

// A real listener for the realtime tests, wired the way main.ts does it
const listener = Bun.serve<Connection>({
  port: 0,
  websocket: services.realtime.handlers,
  fetch(req, bun) {
    if (new URL(req.url).pathname === "/api/v1/realtime")
      return services.realtime.upgrade(req, bun);
    return server.app.hono.fetch(req, bun);
  },
});
services.realtime.attach(listener);
afterAll(async () => {
  await listener.stop(true);
  await services.close();
});

// ---------- Helpers ---------- //

const PROTOBUF = { "content-type": "application/x-protobuf" };

/** Starts sharing a note as `owner`: a new space with its epoch-0 owner grant. */
async function share(owner: ReadyAccount): Promise<string> {
  const spaceId = Bun.randomUUIDv7();
  const ownerGrant = await grant(
    owner.deviceKey,
    owner.deviceId,
    spaceId,
    0,
    owner.userId,
  );
  const response = await owner.api("/shares", {
    method: "POST",
    json: {
      spaceId,
      grant: { wrapped: ownerGrant.wrapped, signature: ownerGrant.signature },
    },
  });
  expect(response.status).toBe(201);
  return spaceId;
}

/** Pushes one note-body update as `who` (a device or a link session). */
function pushDoc(
  call: (
    path: string,
    init?: RequestInit & { json?: unknown },
  ) => Promise<Response> | Response,
  spaceId: string,
  docId: string,
  author: string,
  epoch = 0,
) {
  return call("/sync/push", {
    method: "POST",
    headers: PROTOBUF,
    body: toBinary(
      PushRequestSchema,
      create(PushRequestSchema, {
        spaceId,
        docs: [
          {
            docId,
            envelopes: [
              envelope({
                kind: KIND.docUpdate,
                spaceId,
                epoch,
                objectId: docId,
                deviceId: author,
              }),
            ],
          },
        ],
      }),
    ),
  });
}

/** Adds `member` to the owner's space with `role`, and wraps the key for them at `epoch`. */
async function addMember(
  owner: ReadyAccount,
  spaceId: string,
  member: ReadyAccount,
  role: number,
  epoch = 0,
) {
  const added = await owner.api(`/shares/${spaceId}/people`, {
    method: "POST",
    json: { email: member.email, role },
  });
  expect(added.status).toBe(201);
  expect((await body(added)).member.userId).toBe(member.userId);
  const granted = await owner.api(
    `/shares/${spaceId}/people/${member.userId}/grant`,
    {
      method: "POST",
      json: {
        ...(await grant(
          owner.deviceKey,
          owner.deviceId,
          spaceId,
          epoch,
          member.userId,
          role,
        )),
        epoch,
      },
    },
  );
  expect(granted.status).toBe(200);
}

/** A link for the owner's space: its signing key and the create request. */
async function makeLink(
  owner: ReadyAccount,
  spaceId: string,
  role: number,
  epoch = 0,
) {
  const linkKey = await signingKey();
  const linkId = Bun.randomUUIDv7();
  const certificate = await linkCertificate(
    owner.deviceKey,
    owner.deviceId,
    spaceId,
    linkId,
    role,
    linkKey.publicKey,
  );
  const response = await owner.api(`/shares/${spaceId}/link`, {
    method: "POST",
    json: {
      id: linkId,
      role,
      certificate: b64(certificate),
      wrap: b64(random(72)),
      sealedSecret: b64(random(72)),
      epoch,
    },
  });
  return { linkKey, linkId, response };
}

/** Opens a link session the way the share page does, optionally as an editing guest. */
async function openLink(
  linkId: string,
  linkKey: SigningKey,
  spaceId: string,
  asGuest: boolean,
) {
  const { challenge } = await body(
    await request(`/api/v1/links/${linkId}/challenge`, { method: "POST" }),
  );
  const signature = await linkKey.sign(
    linkSessionMessage(
      linkId,
      new Uint8Array(Buffer.from(challenge, "base64url")),
    ),
  );
  let guest: { id: string; key: SigningKey } | undefined;
  const json: Record<string, unknown> = {
    challenge,
    signature: b64(signature),
  };
  if (asGuest) {
    const key = await signingKey();
    const id = Bun.randomUUIDv7();
    guest = { id, key };
    json.guest = {
      id,
      signPk: b64(key.publicKey),
      certificate: b64(
        await guestCertificate(linkKey, spaceId, linkId, id, key.publicKey),
      ),
    };
  }
  const response = await request(`/api/v1/links/${linkId}/session`, {
    method: "POST",
    json,
  });
  const session = response.status === 201 ? await body(response) : null;
  const call = (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${session?.token}`);
    return request(`/api/v1${path}`, { ...init, headers });
  };
  return { response, session, guest, call };
}

/** Opens a realtime socket with a ticket from `call`. */
async function connect(
  call: (path: string, init?: RequestInit) => Promise<Response> | Response,
) {
  const { ticket } = await body(
    await call("/realtime/ticket", { method: "POST" }),
  );
  const socket = new WebSocket(
    `ws://localhost:${listener.port}/api/v1/realtime?ticket=${ticket}`,
  );
  socket.binaryType = "arraybuffer";
  const frames: ServerFrame[] = [];
  let closed: number | null = null;
  socket.onmessage = (event) =>
    frames.push(
      fromBinary(ServerFrameSchema, new Uint8Array(event.data as ArrayBuffer)),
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
    socket.send(toBinary(ClientFrameSchema, create(ClientFrameSchema, frame)));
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

// ---------- Members and roles ---------- //

describe("shared spaces", () => {
  let owner: ReadyAccount;
  let editor: ReadyAccount;
  let viewer: ReadyAccount;
  let spaceId: string;
  const docId = Bun.randomUUIDv7();

  beforeAll(async () => {
    owner = await readyAccount(server);
    editor = await readyAccount(server);
    viewer = await readyAccount(server);
    spaceId = await share(owner);
    await addMember(owner, spaceId, editor, ROLE.editor);
    await addMember(owner, spaceId, viewer, ROLE.viewer);
    expect(
      (await pushDoc(owner.api, spaceId, docId, owner.deviceId)).status,
    ).toBe(200);
  });

  test("starting to share needs a grant signed by this device", async () => {
    const forged = await signingKey();
    const id = Bun.randomUUIDv7();
    const bad = await grant(forged, owner.deviceId, id, 0, owner.userId);
    const response = await owner.api("/shares", {
      method: "POST",
      json: {
        spaceId: id,
        grant: { wrapped: bad.wrapped, signature: bad.signature },
      },
    });
    expect(response.status).toBe(400);
    expect((await body(response)).error.code).toBe("bad_grant");
  });

  test("members see the note under shared with them, with the roster to check signatures", async () => {
    const list = await body(await viewer.api("/shares"));
    const entry = list.shared.find(
      (row: { spaceId: string }) => row.spaceId === spaceId,
    );
    expect(entry).toMatchObject({
      role: ROLE.viewer,
      ownerId: owner.userId,
      hasKey: true,
    });
    const roster = await body(await viewer.api(`/shares/${spaceId}`));
    expect(roster.space.ownerId).toBe(owner.userId);
    expect(
      roster.people.map((p: { userId: string }) => p.userId).sort(),
    ).toEqual([owner.userId, editor.userId, viewer.userId].sort());
    // Emails and invites only go to the owner
    expect(
      roster.people.every((p: { email: string | null }) => p.email === null),
    ).toBe(true);
    const ownerView = await body(await owner.api(`/shares/${spaceId}`));
    expect(
      ownerView.people.find(
        (p: { userId: string }) => p.userId === viewer.userId,
      ).email,
    ).toBe(viewer.email);
    expect(roster.grants.length).toBe(3);
    expect(roster.people[0].devices[0].certificate).toBeString();
  });

  test("the server only relays updates from editors: a viewer's push is refused", async () => {
    expect(
      (await pushDoc(editor.api, spaceId, docId, editor.deviceId)).status,
    ).toBe(200);
    const refused = await pushDoc(viewer.api, spaceId, docId, viewer.deviceId);
    expect(refused.status).toBe(404);
    // Viewers still read
    const changes = await viewer.api(`/sync/spaces/${spaceId}/changes?since=0`);
    expect(changes.status).toBe(200);
    expect(
      fromBinary(ChangesSchema, new Uint8Array(await changes.arrayBuffer()))
        .docs[0]?.docId,
    ).toBe(docId);
  });

  test("someone outside the note can't read it, and only the owner manages it", async () => {
    const stranger = await readyAccount(server);
    expect(
      (await stranger.api(`/sync/spaces/${spaceId}/changes?since=0`)).status,
    ).toBe(404);
    expect((await stranger.api(`/shares/${spaceId}`)).status).toBe(404);
    const add = await editor.api(`/shares/${spaceId}/people`, {
      method: "POST",
      json: { email: stranger.email, role: ROLE.editor },
    });
    expect(add.status).toBe(404);
    expect(
      (
        await editor.api(`/shares/${spaceId}/people/${viewer.userId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
  });

  test("changing a role needs a grant signed for the new role", async () => {
    const wrong = await grant(
      owner.deviceKey,
      owner.deviceId,
      spaceId,
      0,
      viewer.userId,
      ROLE.viewer,
    );
    const refused = await owner.api(
      `/shares/${spaceId}/people/${viewer.userId}`,
      { method: "PUT", json: { ...wrong, role: ROLE.editor, epoch: 0 } },
    );
    expect(refused.status).toBe(400);
    const right = await grant(
      owner.deviceKey,
      owner.deviceId,
      spaceId,
      0,
      viewer.userId,
      ROLE.editor,
    );
    expect(
      (
        await owner.api(`/shares/${spaceId}/people/${viewer.userId}`, {
          method: "PUT",
          json: { ...right, epoch: 0 },
        })
      ).status,
    ).toBe(200);
    expect(
      (await pushDoc(viewer.api, spaceId, docId, viewer.deviceId)).status,
    ).toBe(200);
    // And back
    const back = await grant(
      owner.deviceKey,
      owner.deviceId,
      spaceId,
      0,
      viewer.userId,
      ROLE.viewer,
    );
    expect(
      (
        await owner.api(`/shares/${spaceId}/people/${viewer.userId}`, {
          method: "PUT",
          json: { ...back, epoch: 0 },
        })
      ).status,
    ).toBe(200);
    expect(
      (await pushDoc(viewer.api, spaceId, docId, viewer.deviceId)).status,
    ).toBe(404);
  });

  test("removing someone ends their access at once and owes a new key; rotating settles it", async () => {
    const leaving = await readyAccount(server);
    await addMember(owner, spaceId, leaving, ROLE.editor);
    expect(
      (await pushDoc(leaving.api, spaceId, docId, leaving.deviceId)).status,
    ).toBe(200);
    expect(
      (
        await owner.api(`/shares/${spaceId}/people/${leaving.userId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(
      (await leaving.api(`/sync/spaces/${spaceId}/changes?since=0`)).status,
    ).toBe(404);
    expect(
      (await pushDoc(leaving.api, spaceId, docId, leaving.deviceId)).status,
    ).toBe(404);
    expect(
      (await body(await owner.api("/shares/pending"))).rotations.map(
        (r: { spaceId: string }) => r.spaceId,
      ),
    ).toContain(spaceId);

    // A grant for someone who left is refused, and so is leaving the owner out
    const forLeaver = await grant(
      owner.deviceKey,
      owner.deviceId,
      spaceId,
      1,
      leaving.userId,
      ROLE.editor,
    );
    const bad = await owner.api(`/shares/${spaceId}/rotate`, {
      method: "POST",
      json: { epoch: 1, grants: [forLeaver], wrappedPrevious: b64(random(72)) },
    });
    expect(bad.status).toBe(400);
    const grants = [
      await grant(
        owner.deviceKey,
        owner.deviceId,
        spaceId,
        1,
        owner.userId,
        ROLE.owner,
      ),
      await grant(
        owner.deviceKey,
        owner.deviceId,
        spaceId,
        1,
        editor.userId,
        ROLE.editor,
      ),
      await grant(
        owner.deviceKey,
        owner.deviceId,
        spaceId,
        1,
        viewer.userId,
        ROLE.viewer,
      ),
    ];
    const rotated = await owner.api(`/shares/${spaceId}/rotate`, {
      method: "POST",
      json: { epoch: 1, grants, wrappedPrevious: b64(random(72)) },
    });
    expect(rotated.status).toBe(200);
    expect((await body(await owner.api("/shares/pending"))).rotations).toEqual(
      [],
    );
    // Members carry on at the new epoch; the leaver isn't one of them
    expect(
      (await pushDoc(editor.api, spaceId, docId, editor.deviceId, 1)).status,
    ).toBe(200);
    expect(
      (await body(await leaving.api("/shares"))).shared.find(
        (row: { spaceId: string }) => row.spaceId === spaceId,
      ),
    ).toBeUndefined();
  });

  test("anyone but the owner can leave", async () => {
    const guest = await readyAccount(server);
    await addMember(owner, spaceId, guest, ROLE.viewer, 1);
    expect(
      (
        await guest.api(`/shares/${spaceId}/people/${guest.userId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    const ownerLeaving = await owner.api(
      `/shares/${spaceId}/people/${owner.userId}`,
      { method: "DELETE" },
    );
    expect((await body(ownerLeaving)).error.code).toBe("owner_leaving");
  });
});

// ---------- Invites ---------- //

describe("invites", () => {
  // Invites to people without an account need a server that lets them sign up
  beforeAll(() => services.settings.set("signup.policy", "open", SYSTEM));
  afterAll(() => services.settings.set("signup.policy", "invite", SYSTEM));

  test("an invite carries no key; the owner's device wraps it once the invitee has keys", async () => {
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    const email = uniqueEmail("invitee");
    sent.length = 0;
    const invited = await owner.api(`/shares/${spaceId}/people`, {
      method: "POST",
      json: { email, role: ROLE.editor, invite: true },
    });
    expect(invited.status).toBe(201);
    const invite = (await body(invited)).invite;
    expect(invite.email).toBe(email);

    // The email says who shared and where to go, and holds nothing secret
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.subject).toContain("shared a note with you");
    expect(sent[0]!.text).not.toContain("#");
    expect(sent[0]!.text).toContain("/app");

    // Nothing to wrap until they have an account with keys
    expect((await body(await owner.api("/shares/pending"))).grants).toEqual([]);
    const invitee = await readyAccount(server, { email });
    const waiting = await body(await invitee.api("/shares"));
    const entry = waiting.shared.find(
      (row: { spaceId: string }) => row.spaceId === spaceId,
    );
    expect(entry).toMatchObject({ hasKey: false, role: ROLE.editor });
    expect(
      (await invitee.api(`/sync/spaces/${spaceId}/changes?since=0`)).status,
    ).toBe(404);

    // The owner's next device online wraps the key for the invitee's published key
    const pending = await body(await owner.api("/shares/pending"));
    expect(pending.grants).toHaveLength(1);
    expect(pending.grants[0]).toMatchObject({
      spaceId,
      userId: invitee.userId,
      role: ROLE.editor,
      epoch: 0,
    });
    expect(pending.grants[0].keys.signPk).toBeString();
    const wrap = await grant(
      owner.deviceKey,
      owner.deviceId,
      spaceId,
      0,
      invitee.userId,
      ROLE.editor,
    );
    expect(
      (
        await owner.api(`/shares/${spaceId}/people/${invitee.userId}/grant`, {
          method: "POST",
          json: { ...wrap, epoch: 0 },
        })
      ).status,
    ).toBe(200);
    expect(
      (await invitee.api(`/sync/spaces/${spaceId}/changes?since=0`)).status,
    ).toBe(200);
    expect((await body(await owner.api("/shares/pending"))).grants).toEqual([]);
  });

  test("the owner can cancel an invite, and invites expire", async () => {
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    const invite = (
      await body(
        await owner.api(`/shares/${spaceId}/people`, {
          method: "POST",
          json: {
            email: uniqueEmail("cancelled"),
            role: ROLE.viewer,
            invite: true,
          },
        }),
      )
    ).invite;
    expect(
      (
        await owner.api(`/shares/${spaceId}/invites/${invite.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect((await body(await owner.api(`/shares/${spaceId}`))).invites).toEqual(
      [],
    );

    // One whose date passed is closed by the sweep and never becomes a membership
    const email = uniqueEmail("late");
    await owner.api(`/shares/${spaceId}/people`, {
      method: "POST",
      json: { email, role: ROLE.viewer, invite: true },
    });
    await services.db
      .sql`update space_invite set expires_at = now() - interval '1 minute' where email = ${email}`;
    expect(await services.sharing.sweepInvites()).toBeGreaterThan(0);
    const late = await readyAccount(server, { email });
    expect((await body(await late.api("/shares"))).shared).toEqual([]);
  });

  test("nobody with that email: nothing is created, and the answer says whether they could sign up", async () => {
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    const add = (email: string, invite?: boolean) =>
      owner.api(`/shares/${spaceId}/people`, {
        method: "POST",
        json: { email, role: ROLE.viewer, invite },
      });
    sent.length = 0;

    // Open sign-up: no invite until the owner asks for one
    const open = uniqueEmail("nobody");
    const asked = await add(open);
    expect(asked.status).toBe(200);
    expect(await body(asked)).toEqual({
      noAccount: { email: open, canSignUp: true },
    });
    expect(sent).toHaveLength(0);
    expect((await body(await owner.api(`/shares/${spaceId}`))).invites).toEqual(
      [],
    );

    // Invite only: the link is the only way in, and an invite is refused outright
    await services.settings.set("signup.policy", "invite", SYSTEM);
    const closed = uniqueEmail("closed");
    expect(await body(await add(closed))).toEqual({
      noAccount: { email: closed, canSignUp: false },
    });
    const refused = await add(closed, true);
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.code).toBe("signup_closed");

    // Allowed domains: only addresses the server would take
    await services.settings.set("signup.policy", "domains", SYSTEM);
    await services.settings.set("signup.allowedDomains", ["team.test"], SYSTEM);
    expect(
      (await body(await add(`new-${Bun.randomUUIDv7().slice(-8)}@team.test`)))
        .noAccount.canSignUp,
    ).toBe(true);
    expect(
      (await body(await add(uniqueEmail("outside")))).noAccount.canSignUp,
    ).toBe(false);
    expect(sent).toHaveLength(0);
    expect((await body(await owner.api(`/shares/${spaceId}`))).invites).toEqual(
      [],
    );
    await services.settings.set("signup.allowedDomains", [], SYSTEM);
    await services.settings.set("signup.policy", "open", SYSTEM);
  });

  test("an account that hasn't set up encryption is invited, whatever the sign-up policy", async () => {
    await services.settings.set("signup.policy", "closed", SYSTEM);
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    const email = uniqueEmail("no-keys");
    await services.accounts.provision(
      { email, name: "No keys yet", password: "correct horse battery" },
      SYSTEM,
    );
    sent.length = 0;
    const invited = await owner.api(`/shares/${spaceId}/people`, {
      method: "POST",
      json: { email, role: ROLE.editor },
    });
    expect(invited.status).toBe(201);
    expect((await body(invited)).invite.email).toBe(email);
    expect(sent).toHaveLength(1);
    await services.settings.set("signup.policy", "open", SYSTEM);
  });

  test("adding people is rate-limited", async () => {
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    let status = 0;
    for (let i = 0; i < 31 && status !== 429; i++)
      status = (
        await owner.api(`/shares/${spaceId}/people`, {
          method: "POST",
          json: { email: uniqueEmail(`burst${i}`), role: ROLE.viewer },
        })
      ).status;
    expect(status).toBe(429);
  });

  test("a free account with something shared can open the web editor for it", async () => {
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    const guest = await readyAccount(server);
    await addMember(owner, spaceId, guest, ROLE.editor);
    // Their plan has neither the web editor nor sync
    const planId = `free-${Bun.randomUUIDv7().slice(-6)}`;
    await services.planAdmin.create(
      {
        id: planId,
        name: "Free",
        description: "",
        features: {},
        quotas: {},
        addon: false,
      },
      SYSTEM,
    );
    await services.planAdmin.grant(
      {
        subjectType: "user",
        subjectId: guest.userId,
        planId,
        validUntil: null,
        graceDays: 14,
        overrides: {},
        externalRef: null,
      },
      SYSTEM,
    );
    services.webEditor.forget(guest.userId);
    expect(await services.sharing.hasSharedAccess(guest.userId)).toBe(true);
    expect(
      (await services.entitlements.forUser(guest.userId)).features.webEditor,
    ).toBeUndefined();
    // Guests don't pay: the owner's plan covers writing in the shared note
    expect(
      (await pushDoc(guest.api, spaceId, Bun.randomUUIDv7(), guest.deviceId))
        .status,
    ).toBe(200);
    // Their own space is read-only, as their plan says
    expect(
      (
        await pushDoc(
          guest.api,
          guest.spaceId,
          Bun.randomUUIDv7(),
          guest.deviceId,
        )
      ).status,
    ).toBe(402);
  });
});

// ---------- Links ---------- //

describe("finding people in your organisations", () => {
  /** Gives an account a name to search for. */
  async function rename(account: ReadyAccount, name: string): Promise<void> {
    await services.db
      .sql`update "user" set name = ${name} where id = ${account.userId}`;
  }

  /** Puts accounts in a new organisation, the first as its owner. */
  async function organisation(...accounts: ReadyAccount[]): Promise<string> {
    const [first, ...rest] = accounts;
    const slug = `team-${Bun.randomUUIDv7().slice(-12)}`;
    const { id } = await services.organizations.create(
      { name: slug, slug, ownerId: first!.userId },
      SYSTEM,
    );
    for (const account of rest)
      await services.organizations.addMember(
        id,
        { userId: account.userId, role: "member" },
        SYSTEM,
      );
    return id;
  }

  /** Searches as `who`, returning the user ids found. */
  async function search(who: ReadyAccount, q: string): Promise<string[]> {
    const response = await who.api(`/shares/people?q=${encodeURIComponent(q)}`);
    expect(response.status).toBe(200);
    return (await body(response)).people.map(
      (person: { userId: string }) => person.userId,
    );
  }

  test("only people who share an organisation with you and have keys, never anyone else", async () => {
    const tag = Bun.randomUUIDv7().slice(-8);
    const me = await readyAccount(server);
    const colleague = await readyAccount(server);
    const otherTeam = await readyAccount(server);
    const nobody = await readyAccount(server);
    await rename(me, `Marta ${tag}`);
    await rename(colleague, `Mara ${tag}`);
    await rename(otherTeam, `Mara ${tag} elsewhere`);
    await rename(nobody, `Mara ${tag} alone`);
    await organisation(me, colleague);
    await organisation(otherTeam);

    // A colleague in the organisation without keys yet isn't offered: nobody could take the key
    const setting = uniqueEmail("setting-up");
    const { id: settingId } = await services.accounts.provision(
      {
        email: setting,
        name: `Mara ${tag} setting up`,
        password: "correct horse battery",
      },
      SYSTEM,
    );
    const [org] = await services.db
      .sql`select organization_id from member where user_id = ${me.userId}`;
    await services.organizations.addMember(
      org.organization_id,
      { userId: settingId, role: "member" },
      SYSTEM,
    );

    // By name and by email, the colleague only; never me
    expect(await search(me, `mar ${tag}`)).toEqual([]);
    expect(await search(me, `ra ${tag}`)).toEqual([colleague.userId]);
    expect(
      await search(me, colleague.email.slice(0, 10).toUpperCase()),
    ).toEqual([colleague.userId]);
    expect(await search(me, tag)).toEqual([colleague.userId]);

    // The answer has their name and email and nothing else
    const response = await me.api(`/shares/people?q=${tag}`);
    expect((await body(response)).people).toEqual([
      { userId: colleague.userId, name: `Mara ${tag}`, email: colleague.email },
    ]);

    // Someone in no organisation finds nobody, not even by an exact email
    expect(await search(nobody, tag)).toEqual([]);
    expect(await search(nobody, colleague.email)).toEqual([]);
    expect(await search(otherTeam, tag)).toEqual([]);

    // Too short to search
    expect((await me.api(`/shares/people?q=m`)).status).toBe(400);
    expect((await me.api(`/shares/people`)).status).toBe(400);
  });

  test("at most ten at a time, with a rate of its own that leaves adding by email alone", async () => {
    const tag = Bun.randomUUIDv7().slice(-8);
    const me = await readyAccount(server);
    const team: ReadyAccount[] = [];
    for (let i = 0; i < 12; i++) {
      const person = await readyAccount(server);
      await rename(person, `Lee ${tag} ${String(i).padStart(2, "0")}`);
      team.push(person);
    }
    await organisation(me, ...team);
    expect(await search(me, tag)).toHaveLength(10);

    // Searching as fast as anyone types runs out after a minute's worth
    let status = 0;
    for (let i = 0; i < 61 && status !== 429; i++)
      status = (await me.api(`/shares/people?q=${tag}`)).status;
    expect(status).toBe(429);

    // Adding people by email still works
    const spaceId = await share(me);
    await addMember(me, spaceId, team[0]!, ROLE.viewer);
  });
});

describe("links", () => {
  let owner: ReadyAccount;
  let spaceId: string;
  const docId = Bun.randomUUIDv7();

  beforeAll(async () => {
    owner = await readyAccount(server);
    spaceId = await share(owner);
    await pushDoc(owner.api, spaceId, docId, owner.deviceId);
  });

  test("a link's certificate must be signed by the owner's device for its role", async () => {
    const linkKey = await signingKey();
    const linkId = Bun.randomUUIDv7();
    const cert = await linkCertificate(
      owner.deviceKey,
      owner.deviceId,
      spaceId,
      linkId,
      ROLE.viewer,
      linkKey.publicKey,
    );
    const mismatched = await owner.api(`/shares/${spaceId}/link`, {
      method: "POST",
      json: {
        id: linkId,
        role: ROLE.editor,
        certificate: b64(cert),
        wrap: b64(random(72)),
        sealedSecret: b64(random(72)),
        epoch: 0,
      },
    });
    expect(mismatched.status).toBe(400);
  });

  test("an editing link: anonymous guests prove the link, read, write as their guest key, and share presence", async () => {
    const { linkKey, linkId, response } = await makeLink(
      owner,
      spaceId,
      ROLE.editor,
    );
    expect(response.status).toBe(201);
    expect(await body(await request(`/api/v1/links/${linkId}`))).toMatchObject({
      role: "editor",
      ownerName: "Device owner",
    });

    // Without the link's key, no session
    const forged = await openLink(linkId, await signingKey(), spaceId, false);
    expect(forged.response.status).toBe(403);

    const guest = await openLink(linkId, linkKey, spaceId, true);
    expect(guest.response.status).toBe(201);
    expect(guest.session).toMatchObject({
      role: ROLE.editor,
      spaceId,
      guest: true,
      wrapEpoch: 0,
    });
    expect(
      (await guest.call(`/sync/spaces/${spaceId}/changes?since=0`)).status,
    ).toBe(200);
    expect((await guest.call(`/links/${linkId}/roster`)).status).toBe(200);
    expect(
      (await body(await guest.call(`/links/${linkId}/roster`))).guests.map(
        (g: { id: string }) => g.id,
      ),
    ).toContain(guest.guest!.id);

    // Writing works only as the guest key it registered
    expect(
      (await pushDoc(guest.call, spaceId, docId, guest.guest!.id)).status,
    ).toBe(200);
    expect(
      (await pushDoc(guest.call, spaceId, docId, owner.deviceId)).status,
    ).toBe(400);
    // Nothing outside the link's note
    expect(
      (await guest.call(`/sync/spaces/${owner.spaceId}/changes?since=0`))
        .status,
    ).toBe(404);
    expect((await guest.call("/shares")).status).toBe(401);

    // Presence flows between the owner and the guest, never stored
    const ownerSocket = await connect(owner.api);
    const guestSocket = await connect(guest.call);
    ownerSocket.send({
      ref: 1,
      message: { case: "subscribe", value: { docIds: [docId] } },
    });
    guestSocket.send({
      ref: 2,
      message: { case: "subscribe", value: { docIds: [docId] } },
    });
    await ownerSocket.waitFor(
      (f) => f.message.case === "ack" && f.message.value.ref === 1,
    );
    await guestSocket.waitFor(
      (f) => f.message.case === "ack" && f.message.value.ref === 2,
    );
    const presence = envelope({
      kind: KIND.presence,
      spaceId,
      epoch: 0,
      objectId: docId,
      deviceId: guest.guest!.id,
    });
    guestSocket.send({
      ref: 3,
      message: { case: "presence", value: { docId, envelope: presence } },
    });
    const relayed = await ownerSocket.waitFor(
      (f) => f.message.case === "presence",
    );
    expect(
      relayed.message.case === "presence" && relayed.message.value.envelope,
    ).toEqual(presence);
    // Live updates from the guest reach the owner
    guestSocket.send({
      ref: 4,
      message: {
        case: "append",
        value: {
          docId,
          envelopes: [
            envelope({
              kind: KIND.docUpdate,
              spaceId,
              epoch: 0,
              objectId: docId,
              deviceId: guest.guest!.id,
            }),
          ],
        },
      },
    });
    await ownerSocket.waitFor((f) => f.message.case === "updates");

    // Turning the link off ends every session at once and owes a new key
    expect(
      (await owner.api(`/shares/${spaceId}/link`, { method: "DELETE" })).status,
    ).toBe(204);
    for (let i = 0; i < 50 && guestSocket.closed() === null; i++)
      await Bun.sleep(20);
    expect(guestSocket.closed()).toBe(4403);
    expect(
      (await guest.call(`/sync/spaces/${spaceId}/changes?since=0`)).status,
    ).toBe(403);
    expect((await request(`/api/v1/links/${linkId}`)).status).toBe(404);
    expect(
      (await body(await owner.api("/shares/pending"))).rotations.map(
        (r: { spaceId: string }) => r.spaceId,
      ),
    ).toContain(spaceId);
    ownerSocket.socket.close();
  });

  test("a view link reads without an account, but can't write or show presence", async () => {
    // The space was owed a new key; rotate it first (no link is on now)
    const roster = await body(await owner.api(`/shares/${spaceId}`));
    const rotated = await owner.api(`/shares/${spaceId}/rotate`, {
      method: "POST",
      json: {
        epoch: roster.space.epoch + 1,
        grants: [
          await grant(
            owner.deviceKey,
            owner.deviceId,
            spaceId,
            roster.space.epoch + 1,
            owner.userId,
          ),
        ],
        wrappedPrevious: b64(random(72)),
      },
    });
    expect(rotated.status).toBe(200);
    const epoch = roster.space.epoch + 1;
    const { linkKey, linkId, response } = await makeLink(
      owner,
      spaceId,
      ROLE.viewer,
      epoch,
    );
    expect(response.status).toBe(201);

    // A guest key isn't accepted on a view link
    const asGuest = await openLink(linkId, linkKey, spaceId, true);
    expect(asGuest.response.status).toBe(403);
    const viewerSession = await openLink(linkId, linkKey, spaceId, false);
    expect(viewerSession.session).toMatchObject({
      role: ROLE.viewer,
      guest: false,
      wrapEpoch: epoch,
    });
    expect(
      (await viewerSession.call(`/sync/docs/${docId}?after=0`)).status,
    ).toBe(200);
    expect(
      (
        await pushDoc(
          viewerSession.call,
          spaceId,
          docId,
          viewerSession.session.actorId,
          epoch,
        )
      ).status,
    ).toBe(404);

    const socket = await connect(viewerSession.call);
    socket.send({
      ref: 1,
      message: { case: "subscribe", value: { docIds: [docId] } },
    });
    await socket.waitFor((f) => f.message.case === "ack");
    socket.send({
      ref: 2,
      message: {
        case: "presence",
        value: {
          docId,
          envelope: envelope({
            kind: KIND.presence,
            spaceId,
            epoch,
            objectId: docId,
            deviceId: viewerSession.session.actorId,
          }),
        },
      },
    });
    const refused = await socket.waitFor((f) => f.message.case === "error");
    expect(refused.message.case === "error" && refused.message.value.code).toBe(
      "forbidden",
    );
    socket.socket.close();

    // A rotation while a link is on must re-wrap the key for the link
    const next = epoch + 1;
    const withoutLink = await owner.api(`/shares/${spaceId}/rotate`, {
      method: "POST",
      json: {
        epoch: next,
        grants: [
          await grant(
            owner.deviceKey,
            owner.deviceId,
            spaceId,
            next,
            owner.userId,
          ),
        ],
        wrappedPrevious: b64(random(72)),
      },
    });
    expect((await body(withoutLink)).error.code).toBe("link_key_missing");
  });

  test("reports reach the queue, carry the key only when the reporter agrees, and moderators can revoke", async () => {
    const roster = await body(await owner.api(`/shares/${spaceId}`));
    const linkId = roster.link.id;
    const secret = Buffer.from(random(32)).toString("base64url");
    const plain = await request(`/api/v1/links/${linkId}/report`, {
      method: "POST",
      json: { reason: "spam" },
    });
    expect(plain.status).toBe(201);
    const withKey = await request(`/api/v1/links/${linkId}/report`, {
      method: "POST",
      json: { reason: "harassment", details: "Threatening messages", secret },
    });
    expect(withKey.status).toBe(201);
    const reportId = (await body(withKey)).id;

    const reports = await services.reports.list({ status: "open" });
    const filed = reports.find((r) => r.id === reportId)!;
    expect(filed).toMatchObject({
      linkId,
      spaceId,
      reason: "harassment",
      details: "Threatening messages",
      withKey: true,
      ownerId: owner.userId,
    });
    const plainId = (await body(plain)).id;
    expect(reports.find((r) => r.id === plainId)?.withKey).toBe(false);
    // The key is sealed at rest
    const [row] = await services.db
      .sql`select sealed_secret from link_report where id = ${reportId}`;
    expect(row.sealed_secret).not.toContain(secret);

    // An admin opens it, which is audited, then revokes the link
    const admin = { type: "user" as const, id: "admin-test" };
    const { url } = await services.reports.reveal(reportId, admin);
    expect(url).toBe(`http://localhost:8080/shared/${linkId}#${secret}`);
    await services.reports.resolve(reportId, "revoked", admin);
    expect((await request(`/api/v1/links/${linkId}`)).status).toBe(404);
    const audit = await services.db
      .sql`select action from audit_event where target_id = ${reportId}`;
    expect(audit.map((r: { action: string }) => r.action)).toEqual(
      expect.arrayContaining(["report.reveal", "report.revoke"]),
    );
  });
});

// ---------- Account rotation ---------- //

describe("removing a device rotates the account keys", () => {
  test("the new keys are signed by the old ones, every device is re-certified, and the removed one gets nothing", async () => {
    const me = await readyAccount(server);
    // A second device, approved the usual way
    const second = await signingKey();
    const secondId = Bun.randomUUIDv7();
    const secondEnc = random(32);
    const { deviceCertificateMessage } =
      await import("../src/crypto/signatures.ts");
    const certifiedAtMs = Date.now();
    const secondCert = await me.accountKey.sign(
      deviceCertificateMessage({
        accountId: me.userId,
        deviceId: secondId,
        signPk: second.publicKey,
        encPk: secondEnc,
        certifiedAtMs,
      }),
    );
    await services.db
      .sql`insert into device (id, user_id, name, platform, sign_pk, enc_pk, certificate, certified_at_ms) values (${secondId}, ${me.userId}, 'Second', 'linux', ${second.publicKey}, ${secondEnc}, ${secondCert}, ${certifiedAtMs})`;
    const third = await signingKey();
    const thirdId = Bun.randomUUIDv7();
    const thirdEnc = random(32);
    const thirdCert = await me.accountKey.sign(
      deviceCertificateMessage({
        accountId: me.userId,
        deviceId: thirdId,
        signPk: third.publicKey,
        encPk: thirdEnc,
        certifiedAtMs,
      }),
    );
    await services.db
      .sql`insert into device (id, user_id, name, platform, sign_pk, enc_pk, certificate, certified_at_ms) values (${thirdId}, ${me.userId}, 'Removed', 'linux', ${third.publicKey}, ${thirdEnc}, ${thirdCert}, ${certifiedAtMs})`;

    // The account is in a shared space, owned by someone else
    const other = await readyAccount(server);
    const spaceId = await share(other);
    await addMember(other, spaceId, me, ROLE.editor);

    // Remove the third device, then rotate
    expect(
      (await me.api(`/devices/${thirdId}`, { method: "DELETE" })).status,
    ).toBe(200);
    const next = await signingKey();
    const nextEnc = random(32);
    const statement = await rotationStatement(
      me.userId,
      1,
      me.accountKey,
      next,
      nextEnc,
    );
    const recertify = async (
      id: string,
      sign: Uint8Array,
      enc: Uint8Array,
    ) => ({
      id,
      certifiedAtMs,
      certificate: b64(
        await next.sign(
          deviceCertificateMessage({
            accountId: me.userId,
            deviceId: id,
            signPk: sign,
            encPk: enc,
            certifiedAtMs,
          }),
        ),
      ),
    });
    const directory = await body(await me.api("/keys"));
    const myDevice = directory.devices.find(
      (d: { id: string }) => d.id === me.deviceId,
    );
    const rotation = {
      statement: b64(statement),
      devices: [
        await recertify(
          me.deviceId,
          new Uint8Array(Buffer.from(myDevice.signPk, "base64url")),
          new Uint8Array(Buffer.from(myDevice.encPk, "base64url")),
        ),
        await recertify(secondId, second.publicKey, secondEnc),
      ],
      handoffs: [{ deviceId: secondId, sealed: b64(random(180)) }],
      recoveryWrap: b64(random(180)),
      personalSpace: {
        epoch: 1,
        grant: await grant(
          me.deviceKey,
          me.deviceId,
          me.spaceId,
          1,
          me.userId,
        ).then(({ wrapped, signature }) => ({ wrapped, signature })),
        wrappedPrevious: b64(random(72)),
      },
    };

    // A statement not signed by the current keys is refused
    const forged = await rotationStatement(
      me.userId,
      1,
      await signingKey(),
      next,
      nextEnc,
    );
    const refused = await me.api("/keys/rotate", {
      method: "POST",
      json: { ...rotation, statement: b64(forged) },
    });
    expect((await body(refused)).error.code).toBe("bad_rotation");
    // Leaving a device out is refused
    const partial = await me.api("/keys/rotate", {
      method: "POST",
      json: { ...rotation, handoffs: [] },
    });
    expect(partial.status).toBe(400);

    const ok = await me.api("/keys/rotate", { method: "POST", json: rotation });
    expect(ok.status).toBe(200);
    expect(await body(ok)).toEqual({ generation: 1 });
    const after = await body(await me.api("/keys"));
    expect(after.account.generation).toBe(1);
    expect(after.account.signPk).toBe(b64(next.publicKey));
    expect(after.account.rotations).toEqual([
      {
        statement: b64(statement),
        previous: b64(
          Buffer.concat([
            me.accountKey.publicKey,
            Buffer.from(directory.account.encPk, "base64url"),
          ]),
        ),
      },
    ]);
    expect(after.recoveryVersion).toBe(2);
    expect(
      after.devices.every((d: { generation: number }) => d.generation === 1),
    ).toBe(true);
    expect(after.removedDevices[0]).toMatchObject({
      id: thirdId,
      generation: 0,
    });

    // The same statement can't be replayed, and an approval can't certify with the old key
    expect(
      (await me.api("/keys/rotate", { method: "POST", json: rotation })).status,
    ).toBe(400);

    // The shared space now owes a new key, which its owner learns about
    expect(
      (await body(await other.api("/shares/pending"))).rotations.map(
        (r: { spaceId: string }) => r.spaceId,
      ),
    ).toContain(spaceId);

    // The second device collects its keys, once
    const handoff = await services.keys.handoff(me.userId, secondId);
    expect(handoff?.generation).toBe(1);
    await services.keys.collectedHandoff(me.userId, secondId, 1);
    expect(await services.keys.handoff(me.userId, secondId)).toBeNull();
  });
});

// ---------- Management ---------- //

describe("moderation through the management operations", () => {
  test("the sharing overview, spaces and links are metadata only", async () => {
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    await makeLink(owner, spaceId, ROLE.viewer);
    const overview = await services.reports.overview();
    expect(overview.sharedSpaces).toBeGreaterThan(0);
    expect(overview.linksOn).toBeGreaterThan(0);
    const spaces = await services.reports.spaces({ ownerId: owner.userId });
    expect(spaces[0]).toMatchObject({
      id: spaceId,
      ownerId: owner.userId,
      members: 1,
    });
    expect(Object.keys(spaces[0]!).sort()).toEqual([
      "bytes",
      "createdAt",
      "epoch",
      "id",
      "linkId",
      "linkRole",
      "members",
      "openReports",
      "ownerEmail",
      "ownerId",
    ]);
    const links = await services.reports.links({ state: "on" });
    expect(links.some((link) => link.spaceId === spaceId)).toBe(true);
  });

  test("stopping sharing deletes the space and tells its members", async () => {
    const owner = await readyAccount(server);
    const member = await readyAccount(server);
    const spaceId = await share(owner);
    await addMember(owner, spaceId, member, ROLE.editor);
    await pushDoc(owner.api, spaceId, Bun.randomUUIDv7(), owner.deviceId);
    expect(
      (await member.api(`/shares/${spaceId}`, { method: "DELETE" })).status,
    ).toBe(404);
    expect(
      (await owner.api(`/shares/${spaceId}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      (await member.api(`/sync/spaces/${spaceId}/changes?since=0`)).status,
    ).toBe(404);
    const [left] = await services.db
      .sql`select count(*)::int as n from sync_doc_update where space_id = ${spaceId}`;
    expect(left.n).toBe(0);
  });
});

describe("the management API's sharing operations", () => {
  test("read with sharing:read, act with sharing:moderate and an idempotency key, refused without the scope", async () => {
    const account = (
      await services.apiKeys.createServiceAccount(
        { name: "Moderation" },
        SYSTEM,
      )
    ).id;
    const reader = (
      await services.apiKeys.createKey(
        account,
        { scopes: ["sharing:read"] },
        SYSTEM,
      )
    ).key;
    const moderator = (
      await services.apiKeys.createKey(
        account,
        { scopes: ["sharing:read", "sharing:moderate"] },
        SYSTEM,
      )
    ).key;
    const manage = (
      path: string,
      key: string,
      init: RequestInit & { json?: unknown } = {},
    ) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${key}`);
      return request(`/api/manage/v1${path}`, { ...init, headers });
    };

    // A reported link
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    const { linkId } = await makeLink(owner, spaceId, ROLE.viewer);
    const reported = await body(
      await request(`/api/v1/links/${linkId}/report`, {
        method: "POST",
        json: { reason: "malware" },
      }),
    );

    expect(
      (await body(await manage("/sharing", reader))).linksOn,
    ).toBeGreaterThan(0);
    const reports = await body(
      await manage("/sharing/reports?status=open", reader),
    );
    expect(
      reports.reports.some((r: { id: string }) => r.id === reported.id),
    ).toBe(true);
    expect(
      (
        await manage(`/sharing/reports/${reported.id}/revoke`, reader, {
          method: "POST",
        })
      ).status,
    ).toBe(403);

    // Revoking needs an idempotency key, then the link is off
    const revoked = await manage(
      `/sharing/reports/${reported.id}/revoke`,
      moderator,
      { method: "POST", headers: { "idempotency-key": Bun.randomUUIDv7() } },
    );
    expect(revoked.status).toBe(204);
    expect((await request(`/api/v1/links/${linkId}`)).status).toBe(404);
    const links = await body(await manage("/sharing/links?state=off", reader));
    expect(
      links.links.find((l: { id: string }) => l.id === linkId),
    ).toMatchObject({ disabledReason: "moderation" });
    // A key without a key to reveal says so
    const reveal = await manage(
      `/sharing/reports/${reported.id}/reveal`,
      moderator,
      { method: "POST", headers: { "idempotency-key": Bun.randomUUIDv7() } },
    );
    expect((await body(reveal)).error.code).toBe("no_key");
  });
});

describe("moving a note between the owner's spaces", () => {
  test("a note's body moves into its shared space and back when sharing stops, and nobody else can take it", async () => {
    const owner = await readyAccount(server);
    const noteId = Bun.randomUUIDv7();
    expect(
      (await pushDoc(owner.api, owner.spaceId, noteId, owner.deviceId)).status,
    ).toBe(200);

    // Sharing it: the personal copy goes, and the body starts again in the new space
    const spaceId = await share(owner);
    expect(
      (await pushDoc(owner.api, spaceId, noteId, owner.deviceId)).status,
    ).toBe(409);
    expect(
      (await owner.api(`/sync/docs/${noteId}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      (await pushDoc(owner.api, spaceId, noteId, owner.deviceId)).status,
    ).toBe(200);
    const head = fromBinary(
      ChangesSchema,
      new Uint8Array(
        await (
          await owner.api(`/sync/spaces/${spaceId}/changes?since=0`)
        ).arrayBuffer(),
      ),
    ).docs[0]!;
    expect(head).toMatchObject({ docId: noteId, deleted: false });

    // Someone else can't move a deleted body of the owner's into their own space
    const other = await readyAccount(server);
    const stolen = Bun.randomUUIDv7();
    await pushDoc(owner.api, owner.spaceId, stolen, owner.deviceId);
    await owner.api(`/sync/docs/${stolen}`, { method: "DELETE" });
    expect(
      (await pushDoc(other.api, other.spaceId, stolen, other.deviceId)).status,
    ).toBe(409);

    // Stopping sharing lets the owner put it back in their own space
    expect(
      (await owner.api(`/shares/${spaceId}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      (await pushDoc(owner.api, owner.spaceId, noteId, owner.deviceId)).status,
    ).toBe(200);
  });
});
