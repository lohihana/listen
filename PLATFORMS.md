# Listener platform checks

Use [the setup guide](OPERATIONS.md) for owner approval, identity, native commands,
health, credentials and recovery. These notes cover the platform-specific
parts of the standalone build. **Unsigned beta preview.** Native macOS
and Windows operation is unqualified. Respect all OS security prompts and
stop if policy blocks installation. Compiling a target or passing a simulated manager test does
not establish that the OS will start, signal or preserve a job as intended.

| Target | Background lifetime | Requirements |
| --- | --- | --- |
| Linux x64 and arm64 | Per-user systemd. Ask the owner about linger, home and credentials across logout or boot. | Local locking and atomic rename, util-linux `/usr/bin/flock`, GNU `/usr/bin/env -S` and procfs. The Linux Node development entry uses its own unit command. |
| macOS arm64 and x64 | LaunchAgent in the signed-in owner's GUI domain, at login and immediately on install. | Local APFS with directory locking and standard file and directory sync, `/bin/launchctl`, trusted `~/Library/LaunchAgents`, and a user-owned executable. Browser pairing uses `/usr/bin/open`. |
| Windows x64 (preview only) | Task Scheduler in the signed-in owner's interactive session, at logon and immediately on install. | Standard user with permission to register a personal logon task, local NTFS, built-in Windows PowerShell and Task Scheduler COM. No saved password. Browser pairing uses the system URL handler. |

Sleep suspends polling. A forced logout or power loss can interrupt a child.
At the next login, verify service state and polling. Reconcile ambiguous work
before retiring the journal. No service changes host security policy, adds
login privileges or guarantees delivery while the machine is unavailable.

## CPU, system libraries and unsigned downloads

The supported x64 baseline for this beta includes AVX. Check that the host
or VM exposes it. Linux x64 and arm64 require glibc 2.17 or later. These
builds do not target musl. The service also needs the tools listed above.

Windows is an unsigned preview only. The stock `Restricted` execution
policy on Windows client systems blocks PowerShell scripts. Stop if
blocked. Do not lower the policy. Downloads through curl or .NET can
arrive without an OS warning. Verify the installer against an independently
trusted SHA-256 pin before running it, even if the OS says nothing.

## Before starting

- Use a trusted, verified binary at its permanent absolute path. Invoke it with
  a clean environment, including for status. Runtime options can take effect
  before the listener starts. The service launches with a minimal environment.
  Remember to supply the child's own approved paths and variables in its config.
- For both desktops use a private OAuth or scoped token file for the service.
  Prepare an existing private parent outside the workspace and package for
  the config, credential and separate journal directory. Use canonical paths,
  distinct files, no symbolic links or hardlinks and no shared writable
  ancestors. Desktop service setup needs list access to the executable
  and config directories and their parents. It checks the spelling of each
  component and refuses ambiguous paths. The same OS user can still read
  owner-accessible files.
- On macOS use mode 0700 on private directories, 0600 on private files and
  no extended ACL grants. Keep `=` out of the executable path on both Unix
  platforms. Use an ordinary unprivileged account. Keep the generated
  `~/Library/LaunchAgents/com.lohihana.listen.*.plist` intact.
- On Windows use drive-qualified absolute paths with backslashes (double
  them in JSON). Keep paths under 260 characters, including the OAuth
  staging suffix and the service receipt beside the config. Use direct
  `.exe` commands. Avoid batch files, junctions, redirected folders, network
  drives, alternate streams, short aliases and reparse points. For pairing,
  keep the signed-in user's `USERPROFILE`, `LOCALAPPDATA`, `APPDATA` and
  `TEMP` available to the browser opener. Use a folder
  owned by the current user with a DACL granting the owner full control,
  including inheritance on files and subfolders. Only the owner and trusted
  OS principals (SYSTEM, Administrators, TrustedInstaller) may have access.
  Leave the zero-byte lock files in place. Open handles enforce exclusion.
  Preserve the private `.lohihana-listen-*.task` receipt, which binds the
  registered definition and its security descriptor. An interrupted
  registration without a matching receipt requires owner inspection.
- Windows uses a hidden PowerShell process to start the binary without
  shell expansion and with only SystemRoot and the task's current instance
  ID. It waits for the listener and closes the listener's stdin pipe to
  request a drain on disable. Registration uses an [interactive token](https://learn.microsoft.com/windows/win32/taskschd/taskfolder-registertaskdefinition)
  and a logon trigger for the current user. If PowerShell, the scheduler,
  permissions or the native interfaces are unavailable, stop setup.
  Never request elevation, bypass policy or register a system task.

## Operate and upgrade

Use the same executable, OS account and private config for each command.
Here `lohihana` stands for that verified absolute executable in a clean
environment. Replace `PRIVATE_FILE` with the quoted absolute config path.

| Command | Effect |
| --- | --- |
| `lohihana listen check --config PRIVATE_FILE` | Check private inputs, native executables and listener discovery. It cannot prove the child has board access. |
| `lohihana listen install --config PRIVATE_FILE` | With explicit unattended approval, enable and start pickup. Repeat with the same settings. Use `--kinds` only as approved. |
| `lohihana listen status --config PRIVATE_FILE` | Inspect manager and matching invocation. Unknown activity stays unknown after a restart until fresh evidence arrives. |
| `lohihana listen stop --config PRIVATE_FILE` | Disable startup and drain the service. Retain registration and state. To re-enable, check and install again. |
| `lohihana listen uninstall --config PRIVATE_FILE --keep-state` | Disable, drain and unregister for an upgrade while retaining the reconciled session map. |
| `lohihana listen uninstall --config PRIVATE_FILE` | Disable, drain and unregister, then remove the resolved local session map. |

Stop with the **old binary** before switching versions. Keep the prior
verified executable, run uninstall with `--keep-state`, and use check and
install with the new version only if compatible with the journal and
owner-approved launch context. Repeat the original kind selection. Roll
back by the same procedure only when the old version understands all
current state. Never overwrite or restore a journal or credential from a
backup to force rollback. A new registration refuses outstanding attempts
and reports. Use the original listener and [recovery guidance](OPERATIONS.md)
to reconcile them first.

Service stop leaves an independent foreground process alone. In the
foreground use SIGTERM on Unix or Ctrl+Break on Windows to drain. Ctrl+C
forces a stop. On Unix the listener can terminate a supervised process
group it started. Independent work started by a command may outlive the
listener. Check the native session before retrying. Uninstall does not
delete the binary, private config, credentials or native sessions. Review
binary removal separately and have the sponsor revoke only the intended
listener connection. Neither action cancels an acknowledged pickup.

## Native qualification still required

1. On **each** target, verify source, release provenance, architecture,
   digest, runtime options and the clean environment on a fresh standard
   account. The desktop code uses [Bun's experimental FFI](https://bun.sh/docs/runtime/ffi)
   for OS calls. Exercise those calls on both CPU families where applicable.
2. From a trusted test checkout, use Node 24 to run
   `node test/platform-smoke.mjs ABSOLUTE_BINARY EXISTING_PRIVATE_PARENT`.
   This manual test creates a disposable directory, uses an invalid local
   token and exercises exclusive startup, abrupt exit, restart and aliases.
   It never requests service installation. Also check unsafe ACLs, reparse
   points, a blocked rename and an interrupted credential rotation. Confirm
   that no credential or unresolved evidence is lost or disclosed.
3. With separate test-host authority, use a disposable HTTPS board and
   synthetic children. Test a real browser approval and rejection, repeated
   install and stop with work in flight. Compare status to the running
   manager instance. On macOS verify the actual `launchctl print` and
   `print-disabled` formats, launch path, arguments, PID and process birth
   time. On Windows verify registered XML, hidden launch, logged-on principal,
   instance GUID, battery and timeout settings and pipe EOF while draining.
4. Close the terminal, log out, log back in, test sleep and abrupt shutdown,
   and check catch-up without a duplicate launch. Verify Linux cold boot
   separately with owner-configured linger. Test foreign jobs, lock races,
   deleted working directory, changed config, interrupted upgrade, recovery
   and both uninstall variants. Record OS, target, hashes, outcomes, limits
   and teardown before claiming support.
