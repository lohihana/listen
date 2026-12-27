import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { conflict, ServiceError, type DesktopJob, type Unit } from './desktop.js';
import { object, readPrivate } from './local.js';
import { powershell, windowsLock, windowsPath } from './windows.js';

// Task Scheduler inherits an environment we cannot sanitize in the listener
// itself. Keep a hidden supervisor attached to the actual job. Closing its
// private stdin pipe requests a drain, including on supervisor failure.
export function supervisor(name: string, argv: string[]): string {
  if (!/^lohihana-listen-[0-9a-f]{64}$/.test(name) || argv.some(arg => /["\x00-\x1f]/.test(arg))) conflict();
  const [exe, ...args] = argv;
  const encode = (value: string) => Buffer.from(value, 'utf16le').toString('base64');
  const body = `
$ErrorActionPreference = 'Stop'
$s = New-Object -ComObject Schedule.Service
$s.Connect()
$folder = $s.GetFolder('\\')
$name = '${name}'
$task = $folder.GetTask($name)
if (!$task.Enabled) { exit 0 }
$jobs = $task.GetInstances(0)
if ($jobs.Count -ne 1) { exit 1 }
$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encode(exe)}'))
$info.Arguments = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encode(args.map(a => '"' + a + '"').join(' '))}'))
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $true
$info.WorkingDirectory = [Environment]::SystemDirectory
$info.EnvironmentVariables.Clear()
$info.EnvironmentVariables['SystemRoot'] = [IO.Directory]::GetParent($info.WorkingDirectory).FullName
$info.EnvironmentVariables['INVOCATION_ID'] = ([guid]$jobs.Item(1).InstanceGuid).ToString('N')
$p = [Diagnostics.Process]::Start($info)
try {
  while (!$p.WaitForExit(1000)) {
    if (!$folder.GetTask($name).Enabled) { break }
  }
} finally {
  $p.StandardInput.Close()
  $p.WaitForExit()
}
exit $p.ExitCode
`;
  return '-NoLogo -NonInteractive -NoProfile -WindowStyle Hidden -EncodedCommand ' + encode(body);
}

// Create disabled with TASK_CREATE. Bind a private receipt to the registered
// XML and security descriptor, normalizing only the mutable Enabled field.
// Check that receipt again inside the manager operation before any mutation.
export const schedulerScript = `
$r = [Console]::In.ReadToEnd() | ConvertFrom-Json
$s = New-Object -ComObject Schedule.Service
$s.Connect()
$folder = $s.GetFolder('\\')
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($me.User.Value -ne $r.user) { exit 1 }
if ($r.op -eq 'create') {
  $d = $s.NewTask(0)
  $d.Principal.UserId = $r.user
  $d.Principal.LogonType = 3
  $d.Principal.RunLevel = 0
  $d.Settings.Enabled = $false
  $d.Settings.Hidden = $true
  $d.Settings.DisallowStartIfOnBatteries = $false
  $d.Settings.StopIfGoingOnBatteries = $false
  $d.Settings.AllowHardTerminate = $false
  $d.Settings.ExecutionTimeLimit = 'PT0S'
  $d.Settings.MultipleInstances = 2
  $d.Settings.RestartInterval = 'PT1M'
  $d.Settings.RestartCount = 3
  $logon = $d.Triggers.Create(9)
  $logon.UserId = $r.user
  $exec = $d.Actions.Create(0)
  $exec.Path = $PSHOME + '\\powershell.exe'
  $exec.Arguments = $r.command
  $exec.WorkingDirectory = [Environment]::SystemDirectory
  $task = $folder.RegisterTaskDefinition($r.name, $d, 2, $r.user, $null, 3)
} else {
  try { $task = $folder.GetTask($r.name) }
  catch {
    if ($r.op -eq 'inspect' -and $_.Exception.GetBaseException().HResult -eq -2147024894) { 'null'; exit 0 }
    throw
  }
}
$d = $task.Definition
if ($d.Actions.Count -ne 1 -or $d.Actions.Item(1).Type -ne 0 -or
    $d.Actions.Item(1).Path -ne ($PSHOME + '\\powershell.exe') -or
    $d.Triggers.Count -ne 1 -or $d.Triggers.Item(1).Type -ne 9 -or
    $d.Principal.LogonType -ne 3 -or $d.Principal.RunLevel -ne 0) { exit 1 }
$xml = [xml]$task.Xml
$settings = $xml.Task.Settings
$enabled = $settings.SelectSingleNode("*[local-name()='Enabled']")
if ($enabled) { [void]$settings.RemoveChild($enabled) }
$text = $xml.OuterXml + $task.GetSecurityDescriptor(5)
$hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($text))
$stamp = [Convert]::ToBase64String($hash)
$jobs = $task.GetInstances(0)
$id = $null
if ($jobs.Count -gt 1 -or $task.State -eq 0) { exit 1 }
if ($jobs.Count) { $id = ([guid]$jobs.Item(1).InstanceGuid).ToString('N') }
$busy = ($jobs.Count -ne 0 -or $task.State -in @(2,4))
if ($r.op -in @('inspect','create')) {
  @{stamp=$stamp; command=$d.Actions.Item(1).Arguments; enabled=$task.Enabled; busy=$busy; id=$id} | ConvertTo-Json -Compress
  exit 0
}
if ($stamp -cne $r.stamp) { exit 1 }
switch ($r.op) {
  'start' {
    if (!$task.Enabled -and $busy) { exit 1 }
    if (!$task.Enabled) { $task.Enabled = $true }
    if (!$busy) { [void]$task.Run($null) }
  }
  'disable' { $task.Enabled = $false }
  'remove' {
    if ($task.Enabled -or $busy) { exit 1 }
    $folder.DeleteTask($r.name, 0)
  }
  default { exit 1 }
}
`;

type Operation = 'create' | 'inspect' | 'start' | 'disable' | 'remove';

export class LogonTask implements DesktopJob {
  private readonly receipt: string;

  constructor(readonly name: string, private readonly user: string, private readonly dir: string,
    private readonly args: (kinds?: string[]) => string[], private readonly run = powershell) {
    this.receipt = join(dir, '.' + name + '.task');
  }

  definition(kinds?: string[]): string { return supervisor(this.name, this.args(kinds)); }

  lock(): () => void {
    windowsPath(this.dir, 'private');
    return windowsLock(win32.join(this.dir, '.lohihana-service.lock'));
  }

  private call(op: Operation, command?: string) {
    const stamp = lstatSync(this.receipt, { throwIfNoEntry: false }) && readPrivate(this.receipt);
    if (op === 'create' && stamp !== undefined) conflict();
    if (op !== 'create' && op !== 'inspect' && !stamp) conflict();
    const input = JSON.stringify({ op, name: this.name, user: this.user, command, stamp });
    let result;
    try { result = this.run(schedulerScript, input); }
    catch { throw new ServiceError('Check Task Scheduler, PowerShell and the original standard user account.'); }
    if (op !== 'inspect' && op !== 'create') return;
    const data: unknown = JSON.parse(result);
    if (data === null && stamp === undefined && op === 'inspect') return;
    if (!object(data) || typeof data.stamp !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(data.stamp)
        || typeof data.command !== 'string' || typeof data.enabled !== 'boolean' || typeof data.busy !== 'boolean'
        || !(data.id === null || (typeof data.id === 'string' && /^[a-f0-9]{32}$/.test(data.id) && data.busy))) conflict();
    if (op === 'create') {
      if (data.enabled || data.busy || data.command !== command) conflict();
      writeFileSync(this.receipt, data.stamp, { flag: 'wx', mode: 0o600, flush: true });
    } else if (stamp !== data.stamp) conflict();
    return { contents: data.command, enabled: data.enabled, active: data.busy ? 'active' : 'inactive',
      invocation: data.id ?? undefined, loaded: true };
  }

  inspect(): Unit {
    return this.call('inspect') ?? { enabled: false, loaded: false, active: 'inactive' };
  }

  create(definition: string): void { this.call('create', definition); }
  start(): void { this.call('start'); }
  disable(): void { this.call('disable'); }
  remove(): void {
    this.call('remove');
    unlinkSync(this.receipt);
  }
}
