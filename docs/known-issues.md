# Known issues

Problems found in the code that aren't fixed yet. When you fix one, remove it here and update the area doc that mentions it.

## Consistency and tidiness

- **The `sync` and `backup` features never appear in the capabilities document** (no probe in `Services.create`), and `backup` is never checked anywhere.
- **Declared but never emitted:** the webhook events `account.verified`, `entitlement.expiring` and `usage.period_closed`; the `refused` value of `RemoteTaskReason`; `EmailTemplates.invite`.
- **`buf breaking` is configured but never run** (`buf.yaml`; `bun run proto` only lints and generates).
- **First-run setup asks for 12 password characters**; Better Auth's minimum elsewhere is 10.
