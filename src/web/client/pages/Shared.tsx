import { NextCard, Step, useServer } from "../ui.tsx";

/**
 * `/shared/<link>` when the server can't open shared links (links are turned off, or it has no
 * web build): the server serves this page instead of the note, and it says what to do instead.
 */
export function SharedLinkPage() {
  const server = useServer();
  return (
    <Step
      title="This shared note can't open here"
      lead={`${server.name} isn't opening shared links in the browser right now.`}
      art="note"
    >
      <NextCard>
        <p>
          <strong>Ask the person who shared it</strong> to add you to the note
          instead.
        </p>
        <p>
          <strong>Still stuck?</strong> Ask whoever runs the server whether
          shared links can be turned on.
        </p>
      </NextCard>
    </Step>
  );
}
