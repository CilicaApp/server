# Known issues

Problems found in the code that aren't fixed yet. When you fix one, remove it here and update the area doc that mentions it.

## Consistency and tidiness

- **The `sync` and `backup` features never appear in the capabilities document** (no probe in `Services.create`), and `backup` is never checked anywhere.
- **Declared but never emitted:** the webhook events `account.verified`, `entitlement.expiring` and `usage.period_closed`; the `refused` value of `RemoteTaskReason`; `EmailTemplates.invite`.
- **`buf breaking` is configured but never run** (`buf.yaml`; `bun run proto` only lints and generates).
- **First-run setup asks for 12 password characters**; Better Auth's minimum elsewhere is 10.

## Web editor

- **The web editor's provenance isn't checked when it's installed.** The server checks each release archive against the SHA-256 GitHub publishes for it (`WebEditorReleases.latest`), which proves the bytes are the ones uploaded to the release, not which workflow built them; the build attestation needs Sigstore verification the server can't do without the `gh` CLI or a new dependency. The fix is a signature the server can check with Web Crypto: have the app's release workflow sign `cilica-web-<version>.tar.gz` with an Ed25519 (or the updater's minisign) key and publish the signature beside it, embed the public key here, and refuse archives that don't verify.
- **Shared links, `/unlock` and `/start-over` need the web editor to have been turned on once**, since they serve the same build and the server only downloads it while the editor is on. A server that never turned it on explains those pages instead of opening them, and `passkeyUnlock` stays out of the capabilities document. Turning the editor off keeps the installed release for them, without updates.
