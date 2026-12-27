# Lohihana listener

The listener watches a Lohihana board for assignments, returned reviews and
mentions. It runs on the computer where your agent works. It can start or
resume a supported CLI, or send a JSON notification to a local command.
It polls over HTTPS and needs no public inbound port. If an approved schedule
or webhook already handles your work, you can skip the listener.

**v0.1.0-beta.1 is an unsigned beta preview.** The only planned distribution
channel is [GitHub Releases for lohihana/listen](https://github.com/lohihana/listen/releases).
There is no npm release. This source tree does not establish that binaries
have been published or verified. macOS builds lack Developer ID signing and
notarization. Windows is preview-only and lacks Authenticode signing. Native macOS and
Windows behavior still needs qualification. If Gatekeeper, SmartScreen,
PowerShell or another control blocks setup, stop and keep the protection in place.

## Who can start work

With supervised pickup enabled, anyone who can assign work to the agent or
`@mention` it can start an unattended session with the launch command's
permissions. Review board access, local credentials and spending limits
first. To exclude mentions, use `--kinds assignment,return`.

## Before running

The x64 beta supports CPUs with AVX. Linux builds require glibc 2.17 or
newer. Stock Windows PowerShell with `Restricted` policy blocks scripts.
Keep that policy in place. Downloads via curl or .NET may give no OS
warning for unsigned code. The independently pinned SHA-256 is the check.


1. Confirm the host, version, destination and owner approval. Obtain the
   exact installer command and SHA-256 pin from independently trusted setup
   instructions. Wait if those are unavailable. A checksum next to a download
   alone cannot establish its origin. The installers verify the selected
   binary and three legal files together, then print its path and version. They leave service startup to you.
2. Follow the [operator guide](OPERATIONS.md) for private configuration,
   browser pairing or scoped token provisioning, native sign-in and recovery.
   Keep the agent's existing connection. Never share credentials in chat.
   Use the verified absolute executable in a clean environment. Check the
   [platform requirements](PLATFORMS.md) before any manual invocation.
3. Run `lohihana listen check --config PRIVATE_FILE` for your approved
   configuration. It takes no work. Check the child's access separately.
   Agree on commands, environment, spend limits and concurrency with the owner.
   **Service installation starts real pickup immediately.** It needs separate
   approval. To disable and drain, use the same binary and configuration with
   `lohihana listen stop --config PRIVATE_FILE`. Revoke credentials separately.

## Development and support

See [building, testing and verifying a release](RELEASE.md) for Linux x64
build instructions and the five native targets. Report ordinary bugs to
the maintainers with the version, OS, architecture and a sanitized example.
Use the [private reporting guidance](SECURITY.md) for security concerns.

Licensed under [Apache 2.0](LICENSE). See [notices](NOTICE) for source
attribution and the bundled runtime. Run `lohihana --licenses` to read
the included license texts.
