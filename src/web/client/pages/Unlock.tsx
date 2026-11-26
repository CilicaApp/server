import { Step, useServer } from "../ui.tsx";

/**
 * `/unlock` on a server without the web build: the server serves this page instead of the one
 * that hands keys between a passkey and the Cilica app, and it says what to do instead.
 */
export function UnlockPage() {
  const server = useServer();
  return (
    <Step
      title="Passkey unlock isn't available here"
      lead={`${server.name} doesn't have the page that unlocks Cilica with a passkey. Unlock with another device or your recovery key instead, or ask whoever runs the server.`}
    />
  );
}
