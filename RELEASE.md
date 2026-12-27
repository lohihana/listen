# Building the listener

**Unsigned beta preview · v0.1.0-beta.1** targets GitHub Releases for
`lohihana/listen` only. This build stays local. It uses ad hoc signatures
on macOS binaries and provides no publisher signature. It does not
publish, install a service or make downloads available. Do not run the generated
network commands until the public files have been independently verified
and the commands distributed through a trusted channel.

## Build and test

Use a clean, trusted standalone Git checkout on Linux x64 glibc with
Node 24, npm, Git, `file`, OpenSSL, curl, GNU coreutils, util-linux,
systemd tools, bubblewrap with user namespaces and PowerShell for the
installer test. Start as an unprivileged user at the checkout root.
The release build compiles TypeScript into a fresh staging directory and
refuses to replace an existing `dist/release/` or `dist/bootstrap.json`. Keep previous candidates
separately. Only the cross-target directory needs
`--force` because npm normally rejects foreign OS and CPU packages.
All five Bun inputs are exact, integrity-locked build dependencies.

```sh
npm ci --ignore-scripts
npm ci --prefix compiler --ignore-scripts
npm ci --prefix compiler/targets --force --ignore-scripts
npm test
npm run test:linux-x64
npm run build:release -- lohihana/listen
npm run test:release
pwsh -NoProfile -File test/release-powershell.ps1
```

`release/build.mjs` reads the version from `package.json`, checks executable
formats and macOS code signatures, then records the Git revision, tool versions,
GitHub owner/repository, tag, byte counts and SHA-256 digests in
`dist/release/manifest.json`. Keep `dist/bootstrap.json` private. It contains
the installer commands for the trusted setup guide. Check its source revision,
tag and both installer pins against the verified build before updating that
guide. Upload only the contents of `dist/release/`. The release directory contains
only that manifest, five executables (Linux x64 and arm64, macOS x64 and
arm64, Windows x64), `install.sh`, `install.ps1`, `LICENSE`, `NOTICE` and
`THIRD_PARTY_LICENSES.md`. Each executable also prints these texts with
`--licenses`. The `private` flag prevents npm publication. npm manages build
dependencies only. For a local Linux x64 build alone, use
`npm run build:linux-x64` after the first two installs.

The release test uses a temporary home, disabled networking and a replacement curl
inside bubblewrap. It exercises the generated shell line against the built bytes.
The PowerShell check parses both scripts
and simulates stock and unsafe ACLs, script policy restrictions, TLS selection
and restoration, bad redirects, interrupted transfers, size violations and
tampering. These tests do not qualify
a native macOS or Windows installation.

## Trust and ownership

- The initial commands must come from an independently verified, pinned
  guide. Never execute commands or trust checksums taken only from the
  download site. Each command verifies its installer before invoking it.
  The installer pins one release URL and the executable and document digests.
  Permit a single HTTPS redirect from GitHub to
  `release-assets.githubusercontent.com`. Fail if that arrangement changes.
- Use a trusted standard-user shell and private profile. The installers
  stage the executable and all three legal files in a private directory,
  verify each SHA-256 and run only `--version` in a clean runtime environment.
  They move the complete directory into place without overwriting an existing
  version. A repeat install checks all four files. To verify without installing,
  run the trusted script with `--verify` on Unix or `-Verify` on Windows.
  Unix uses `$HOME/.lohihana-bin/vVERSION/lohihana` and checks private
  permissions and macOS ACLs. Windows uses
  `%LOCALAPPDATA%\Lohihana-bin\vVERSION\lohihana.exe` and checks ancestor
  ownership, ACLs and reparse points. Keep normal PowerShell
  execution policies. Use the returned absolute path and the
  [clean launch instructions](OPERATIONS.md). Neither channel edits PATH,
  configures credentials or starts a service.

## Windows installation requirements

Use a standard user profile on local NTFS. Read and execute grants for
AppContainers on the Local AppData folder are allowed. The installer creates
new directories with an owner-only ACL and rejects foreign access to staged
files and the executable. Trusted OS identities include SYSTEM, Administrators
and TrustedInstaller. Windows downloads explicitly select TLS 1.2, restore
the previous setting and enforce exact byte counts. Unix downloads require
TLS 1.2 or later.

If local policy blocks scripts, stop. Under `Restricted` or `AllSigned`
the unsigned installer cannot complete setup. Keep policy intact. Ask the
administrator to provision the approved executable and all three legal files
at the versioned path above, verify all four SHA-256 digests against
independent pins and check ownership and ACLs
before using the absolute path in a clean environment. This requires separate
approval and does not authorize starting a service.

## Upgrade, rollback and removal

Keep the prior verified version. A failed transfer or occupied destination
must leave it intact. After a hard interruption inspect any private staging
files before discarding them. Never overwrite an unexpected executable.
Fetching a version leaves a running service on its original path.

Use the old binary to stop and drain the listener, inspect status and
resolve any uncertain work. Unregister with `uninstall --keep-state` only
when fully reconciled. Preserve credentials, settings and journal. Confirm
state compatibility and run `check` with the selected version. Obtain
approval before service `install`, which immediately starts pickup. Roll
back using the same sequence and the retained binary only if the state is
compatible. For removal, stop and uninstall the service first. Remove only
the verified, unused version. Revoke the credential separately.
See [listener operations](OPERATIONS.md).

## Before publication

Review source history, [license](LICENSE), [notices](NOTICE) including
runtime redistribution terms, [third-party licenses](THIRD_PARTY_LICENSES.md),
[security reporting](SECURITY.md) and the
[platform checklist](PLATFORMS.md). Document native test coverage and gaps.
Mark the preview as unsigned, including the absence of macOS Developer ID
signing and notarization and Windows Authenticode. Keep OS protections
enabled. Any change to the bytes requires regenerating the dependent
digests, installers and commands. Verify public files independently before
distributing setup instructions.
