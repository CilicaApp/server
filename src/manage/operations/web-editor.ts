import { operation } from "../operation.ts";

/**
 * The web editor's installed release and its updates (plan §18). Turning it on and off, and
 * automatic updates, are the `webEditor.enabled` and `webEditor.autoUpdate` settings
 * (`settings.update`); turning it on queues the install.
 */
export const webEditorOperations = [
  operation({
    id: "webEditor.get",
    method: "GET",
    path: "/web-editor",
    summary:
      "Where the web editor stands: whether it's on, the installed release, when the server last checked GitHub and what it found, any install or check in progress, and the last result (with what went wrong, when it failed). `source` is `folder` when CILICA_WEB_EDITOR_DIR serves a build, which the server never downloads or updates.",
    scope: "settings:read",
    handler: ({ services }) => services.webEditorUpdates.status(),
  }),

  operation({
    id: "webEditor.check",
    method: "POST",
    path: "/web-editor/check",
    summary:
      "Check GitHub for a newer web editor now and install it, or install the latest when the web editor is on but not installed. Runs on a worker node; read `webEditor.get` for the result. Answers 409 while the web editor is off or served from a folder.",
    scope: "settings:write",
    status: 202,
    handler: async ({ services, actor }) => {
      await services.webEditorUpdates.checkNow(actor);
      return services.webEditorUpdates.status();
    },
  }),
];
