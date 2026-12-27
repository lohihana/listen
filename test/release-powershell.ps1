# Exercise the generated scripts offline using synthetic descriptors and HTTP responses.
$ErrorActionPreference = 'Stop'
$assets = (Resolve-Path ./dist/release).Path
$manifest = Get-Content -Raw ./dist/release/manifest.json | ConvertFrom-Json
$installer = Get-Content -Raw ./dist/release/install.ps1
$guide = Get-Content -Raw ./dist/bootstrap.json | ConvertFrom-Json
if ($manifest.PSObject.Properties['commands'] -or $guide.source -ne $manifest.source -or $guide.tag -ne $manifest.tag) {
  throw 'Unexpected public commands or mismatched private guide.'
}
$command = $guide.commands.windows
$null = [scriptblock]::Create($installer)
$null = [scriptblock]::Create($command)
$profileGuard = (Get-Content -Raw ./release/profile.ps1).Trim()
if (!$installer.Contains($profileGuard) -or !$command.Contains((($profileGuard -split '\r?\n').Trim() -join '; '))) {
  throw 'Expected identical profile checks in the command and the installer.'
}
function Replace-Section($Text, $Start, $End, $Value) {
  $i = $Text.IndexOf($Start)
  $j = $Text.IndexOf($End, $i)
  if ($i -lt 0 -or $j -le $i) { throw 'Check test boundaries before running.' }
  $Text.Remove($i, $j - $i).Insert($i, $Value)
}
function Use-Fixture($Text) {
  $Text = Replace-Section $Text 'if ([Environment]' '$trusted =' '$owner="test"; '
  $Text = Replace-Section $Text 'function Get-Descriptor' 'function Assert-Private' ''
  $Text = Replace-Section $Text 'function New-PrivateDirectory' '$parents =' '$local=$fixture; '
  $Text = Replace-Section $Text 'function Get-Response' 'function Get-Asset' ''
  if ($Text.Contains('HttpWebRequest')) { throw 'Expected offline fixture.' }
  return $Text
}
$bootstrap = [scriptblock]::Create((Use-Fixture $command))
$probe = Replace-Section (Use-Fixture $installer) '$run = [Diagnostics.ProcessStartInfo]' 'try {' '$proc = New-TestProbe $Path; '
$install = [scriptblock]::Create($probe)
function Get-ExecutionPolicy {
  if ($unsafe -in 'Restricted','AllSigned') { return $unsafe }
  return 'RemoteSigned'
}
function New-PrivateDirectory($Path) { [void][IO.Directory]::CreateDirectory($Path) }
function Get-Descriptor($Path) {
  function Allow($Sid, $Rights, $Flags = 0) {
    @{ AceType = 'AccessAllowed'; AceFlags = $Flags; SecurityIdentifier = @{ Value = $Sid }; AccessMask = $Rights }
  }
  $kind = if ($Path -eq $fixture) { 'profile' } elseif (!$Path.StartsWith($fixture)) {
    if ([IO.DirectoryInfo]::new($Path).Parent) { 'ancestor' } else { 'volume' }
  } elseif ($Path.EndsWith('.ps1')) { 'script' } else { 'directory' }
  $user = if ($unsafe -eq ('owner-' + $kind)) { 'foreign' } elseif ($kind -in 'volume','ancestor') { 'S-1-5-18' } else { 'test' }
  $rules = @(
    Allow 'test' 0x1f01ff
    Allow 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464' 0x1f01ff
    if ($kind -eq 'profile') {
      Allow 'S-1-15-2-1' 0x1200a9
      Allow 'S-1-15-2-2' 0x1200a9
      Allow 'S-1-15-2-11-22-33-44-55-66-77' 0x1200a9
      if ($unsafe -is [int]) { Allow 'S-1-15-2-1' $unsafe }
    }
    if ($kind -eq 'volume') { Allow 'foreign' 4 }
    if ($kind -eq 'ancestor') {
      Allow 'foreign' 0x1200a9
      Allow 'foreign' 0x1f01ff 8
      if ($unsafe -eq 'delete-child') { Allow 'foreign' 0x40 }
      if ($unsafe -eq 'create-child') { Allow 'foreign' 4 }
    }
    if ($kind -eq $unsafe) { Allow 'foreign' 0x1f01ff }
    if ($unsafe -eq ('read-' + $kind)) { Allow 'S-1-15-2-1' 0x1200a9 }
  )
  return @{ Owner = @{ Value = $user }; DiscretionaryAcl = $rules }
}
function Get-Response($Url) {
  if ([Net.ServicePointManager]::SecurityProtocol -ne [Net.SecurityProtocolType]::Tls12) { throw 'Expected TLS 1.2.' }
  if ($ProgressPreference -ne 'SilentlyContinue') { throw 'Expected quiet downloads.' }
  $name = ([uri]$Url).Segments[-1]
  $target = "https://release-assets.githubusercontent.com/$name"
  if ($unsafe -eq 'redirect') { $target = 'https://release-assets.githubusercontent.com.attacker.invalid/file' }
  $response = [pscustomobject]@{
    Headers = @{ Location = $target }
    StatusCode = 200
    ContentLength = $manifest.artifacts.$name.size
    Source = $null
  }
  $response | Add-Member ScriptMethod GetResponseStream { $this.Source }
  $response | Add-Member ScriptMethod Close { if ($this.Source) { $this.Source.Dispose() } }
  if ($Url -eq $target) {
    $script:downloads++
    if ($name -eq 'install.ps1' -or ($unsafe -eq 'interrupted' -and $name -eq 'NOTICE')) {
      $length = $response.ContentLength
      if ($unsafe -in 'truncated','interrupted') { $length-- }
      if ($unsafe -eq 'oversized') { $length++ }
      $response.Source = [IO.MemoryStream]::new([byte[]]::new($length))
    } else {
      $response.Source = [IO.File]::OpenRead((Join-Path $assets $name))
    }
  }
  return $response
}
function New-TestProbe($Path) {
  $script:probes++
  if (Test-Path -LiteralPath $dir) { throw 'Premature publication.' }
  if ((Get-FileHash -LiteralPath $Path).Hash -ne $manifest.artifacts.'lohihana-windows-x64.exe'.sha256) { throw 'Probe target mismatch.' }
  $stdout = [pscustomobject]@{ Result = $manifest.version }
  $stdout | Add-Member ScriptMethod ReadToEndAsync { return $this }
  $stdout | Add-Member ScriptMethod Wait { param($Timeout) return ($Timeout -eq 2000) }
  $process = [pscustomobject]@{ StandardOutput = $stdout; ExitCode = 0; Hung = ($unsafe -eq 'probe') }
  $process | Add-Member ScriptMethod WaitForExit {
    param($Timeout)
    if ($Timeout -notin 10000,2000) { throw 'Unexpected probe timeout.' }
    return !$this.Hung
  }
  $process | Add-Member ScriptMethod Kill { $script:kills++; $this.Hung = $false }
  $process | Add-Member ScriptMethod Dispose { $script:disposals++ }
  return $process
}
$fixture = Join-Path (Resolve-Path ./dist) ([guid]::NewGuid().ToString())
[void][IO.Directory]::CreateDirectory($fixture)
$before = [Net.ServicePointManager]::SecurityProtocol
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::SystemDefault
  $denied = 'Unexpected access to the listener path.'
  $policy = 'Scripts are restricted. Ask for a verified standalone executable.'
  foreach ($case in @(
    @('Restricted', $policy, 0),
    @('AllSigned', $policy, 0),
    @('owner-ancestor', 'Unexpected listener path owner.', 0),
    @('owner-volume', 'Unexpected listener path owner.', 0),
    @('volume', $denied, 0),
    @('delete-child', $denied, 0),
    @('create-child', $denied, 0),
    @('profile', $denied, 0),
    @(0x2, $denied, 0),
    @(0x40, $denied, 0),
    @(0x40000, $denied, 0),
    @(0x10000000, $denied, 0),
    @('read-directory', $denied, 0),
    @('read-script', $denied, 1),
    @('directory', $denied, 0),
    @('script', $denied, 1),
    @('redirect', 'Untrusted release redirect.', 0),
    @('truncated', 'Truncated release file.', 1),
    @('oversized', 'Oversized release file.', 1),
    @('digest', 'Installer SHA-256 mismatch.', 1)
  )) {
    $unsafe = $case[0]
    $script:downloads = 0
    try { & $bootstrap; throw 'Unexpected success.' } catch {
      if ($_.Exception.Message -ne $case[1]) { throw }
    }
    if ($script:downloads -ne $case[2]) { throw 'Downloaded before validating the destination.' }
    if ([Net.ServicePointManager]::SecurityProtocol -ne 0) { throw 'Bootstrap changed caller TLS.' }
    if (Get-ChildItem -LiteralPath $fixture -Force) { throw 'Left staged data.' }
  }
  $root = Join-Path $fixture 'Lohihana-bin'
  $destination = Join-Path $root $manifest.tag
  $script:probes = 0
  $script:kills = 0
  $script:disposals = 0
  foreach ($case in @(@('interrupted','Truncated release file.'), @('probe','Listener version probe timed out.'))) {
    $unsafe = $case[0]
    try { & $install; throw 'Unexpected success.' } catch {
      if ($_.Exception.Message -ne $case[1]) { throw }
    }
    if (Get-ChildItem -LiteralPath $root -Force) { throw 'Published partial release.' }
  }
  $unsafe = 'clean'
  $null = & $install
  & $install -Verify
  if ($script:probes -ne 2 -or $script:kills -ne 1 -or $script:disposals -ne 2) { throw 'Check probe count and cleanup.' }
  if ([Net.ServicePointManager]::SecurityProtocol -ne 0) { throw 'Installer changed caller TLS.' }
  foreach ($name in @('LICENSE','NOTICE','THIRD_PARTY_LICENSES.md')) {
    $path = Join-Path $destination $name
    if ((Get-FileHash -LiteralPath $path).Hash -ne $manifest.artifacts.$name.sha256) { throw 'Wrong document.' }
    [IO.File]::WriteAllText($path, 'altered')
    try { & $install; throw 'Replaced an occupied destination.' } catch {
      if ($_.Exception.Message -ne 'Listener SHA-256 mismatch.') { throw }
    }
    [IO.File]::Copy((Join-Path $assets $name), $path, $true)
  }
  Write-Output 'PowerShell parser, policy, TLS, ACL, redirect, size, digest and atomic staging checks passed.'
} finally {
  [Net.ServicePointManager]::SecurityProtocol = $before
  [IO.Directory]::Delete($fixture, $true)
}
