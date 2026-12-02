import { NextCard, Step, useServer } from "../ui.tsx";

/**
 * `/unlock` on a server without the web build: the server serves this page instead of the one
 * that hands keys between a passkey and the Cilica app, and it says what to do instead.
 */
export function UnlockPage() {
  const server = useServer();
  return (
    <Step
      title="Passkey unlock isn't available here"
      lead={`${server.name} doesn't have the page that unlocks Cilica with a passkey. You can still unlock your notes in the Cilica app.`}
      art="lock"
    >
      <NextCard>
        <p>
          <strong>In the app,</strong> unlock with another device you're signed
          in on, or with your recovery key. If you expected a passkey to work
          here, ask whoever runs the server.
        </p>
      </NextCard>
    </Step>
  );
}
