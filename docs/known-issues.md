# Known issues

Problems found in the code that aren't fixed yet. When you fix one, remove it here and update the area doc that mentions it.

## Consistency and tidiness

- **The `sync` and `backup` features never appear in the capabilities document** (no probe in `Services.create`), and `backup` is never checked anywhere.
- **Declared but never emitted:** the webhook events `account.verified`, `entitlement.expiring` and `usage.period_closed`; the `refused` value of `RemoteTaskReason`; `EmailTemplates.invite`.
- **`buf breaking` is configured but never run** (`buf.yaml`; `bun run proto` only lints and generates).
- **First-run setup asks for 12 password characters**; Better Auth's minimum elsewhere is 10.

## Sync

- **With S3 blob storage, a confirmed file can still be replaced for a while.** Pre-signed upload links can't refuse a replacement, so for 15 minutes after a ticket was issued (longer for an upload started in that time) its holder can overwrite the file. Size changes are caught and the file removed; same-size replacements fail decryption. Accepted for now; the fix is uploading to a staging key and copying it server-side on confirmation. See "What S3 can't promise" in [sync-keys-and-sharing.md](sync-keys-and-sharing.md).

## Web editor

- **The web editor's provenance isn't checked when it's installed.** The server checks each release archive against the SHA-256 GitHub publishes for it (`WebEditorReleases.latest`), which proves the bytes are the ones uploaded to the release, not which workflow built them; the build attestation needs Sigstore verification the server can't do without the `gh` CLI or a new dependency. The fix is a signature the server can check with Web Crypto: have the app's release workflow sign `cilica-web-<version>.tar.gz` with an Ed25519 (or the updater's minisign) key and publish the signature beside it, embed the public key here, and refuse archives that don't verify.
- **A browser's open realtime socket keeps the topics it already follows when its access narrows.** Every frame is checked against the web editor's access as it is now (`Realtime.actor`), so a browser whose plan drops to `shared` scope, or whose web editor is turned off, can't follow anything new or write. But topics it subscribed to before (its personal space, while it had `full` scope) keep delivering updates until it reconnects. The fix is a hub control message on entitlement changes (`PlanAdmin.onChange`, the organisation operations, the `webEditor.enabled` setting) that drops a person's browser topics on every node, with a close code the web editor reconnects on.
- **Shared links, `/unlock` and `/start-over` need the web editor to have been turned on once**, since they serve the same build and the server only downloads it while the editor is on. A server that never turned it on explains those pages instead of opening them, and `passkeyUnlock` stays out of the capabilities document. Turning the editor off keeps the installed release for them, without updates.
