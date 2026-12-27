param([switch]$Verify)
$ErrorActionPreference = 'Stop'
if ($args.Count) { throw 'Usage: install.ps1 [-Verify]' }
$version = '@VERSION@'
$base = '@BASE@'
$files = @(
@DOCUMENTS@
  @{ Name = 'lohihana.exe'; Asset = 'lohihana-windows-x64.exe'; Size = @SIZE@; Sha = '@SHA@' }
)
@PROFILE@
function Assert-Release($Directory) {
  Assert-Private $Directory $true
  foreach ($file in $files) {
    $path = Join-Path $Directory $file.Name
    Assert-Private $path $false
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $file.Sha) { throw 'Listener SHA-256 mismatch.' }
  }
}
function Assert-Version($Path) {
  $run = [Diagnostics.ProcessStartInfo]::new($Path, '--version')
  $run.UseShellExecute = $false
  $run.RedirectStandardOutput = $true
  $run.EnvironmentVariables.Clear()
  $run.EnvironmentVariables['SystemRoot'] = [IO.Directory]::GetParent([Environment]::SystemDirectory).FullName
  $proc = [Diagnostics.Process]::Start($run)
  try {
    $output = $proc.StandardOutput.ReadToEndAsync()
    if (!$proc.WaitForExit(10000)) {
      $proc.Kill()
      [void]$proc.WaitForExit(2000)
      throw 'Listener version probe timed out.'
    }
    if (!$output.Wait(2000) -or $proc.ExitCode -ne 0 -or $output.Result.Trim() -cne $version) {
      throw 'Listener version mismatch.'
    }
  } finally { $proc.Dispose() }
}
$root = Join-Path $local 'Lohihana-bin'
$dir = Join-Path $root "v$version"
$bin = Join-Path $dir 'lohihana.exe'
if (!$Verify -and !(Test-Path -LiteralPath $root)) { New-PrivateDirectory $root }
Assert-Private $root $true
if (!$Verify -and !(Test-Path -LiteralPath $dir)) {
  $stage = Join-Path $root ([guid]::NewGuid().ToString())
  New-PrivateDirectory $stage
  try {
    Assert-Private $stage $true
    foreach ($file in $files) {
      Get-Asset "$base/$($file.Asset)" (Join-Path $stage $file.Name) $file.Size
    }
    Assert-Release $stage
    Assert-Version (Join-Path $stage 'lohihana.exe')
    [IO.Directory]::Move($stage, $dir)
  } finally {
    if ([IO.Directory]::Exists($stage)) {
      foreach ($file in $files) { [IO.File]::Delete((Join-Path $stage $file.Name)) }
      [IO.Directory]::Delete($stage)
    }
  }
}
Assert-Release $dir
if (!$Verify) { Write-Output "lohihana $version  $bin" }
