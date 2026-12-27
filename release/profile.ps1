$ProgressPreference = 'SilentlyContinue'
if ((Get-ExecutionPolicy) -in 'Restricted','AllSigned') { throw 'Scripts are restricted. Ask for a verified standalone executable.' }
if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
  throw 'Expected Windows x64.'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Use a non-elevated user shell.'
}
$owner = $identity.User.Value
$trusted = @($owner,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
function Get-Descriptor($Path) {
  $acl = Get-Acl -LiteralPath $Path
  [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
}
function Assert-Private($Path, $Directory, $Scope = 'private') {
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSIsContainer -ne $Directory -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Unsafe listener path.'
  }
  $acl = Get-Descriptor $Path
  if ($acl.Owner.Value -notin $trusted -or ($Scope -eq 'private' -and $acl.Owner.Value -ne $owner)) {
    throw 'Unexpected listener path owner.'
  }
  if (!$acl.DiscretionaryAcl.Count) { throw 'Expected explicit or inherited access controls.' }
  foreach ($rule in $acl.DiscretionaryAcl) {
    if ($rule.AceType -notin 'AccessAllowed','AccessDenied') { throw 'Unsupported access rule.' }
    $sid = $rule.SecurityIdentifier.Value
    if ($rule.AceType -eq 'AccessDenied' -or $sid -in $trusted) { continue }
    $rights = $rule.AccessMask
    if ($Scope -ne 'private') {
      $mutation = if ($Scope -eq 'volume') { 0x500d0152 } else { 0x500d0156 }
      if (($rule.AceFlags -band 8) -or !($rights -band $mutation)) { continue }
    }
    if ($Path -eq $local -and !($rights -band (-bnot 0x1200a9)) -and $sid -match '^S-1-15-2-(1|2|\d+(-\d+){6})$') { continue }
    throw 'Unexpected access to the listener path.'
  }
}
function New-PrivateDirectory($Path) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity.User,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  if ($PSVersionTable.PSEdition -eq 'Desktop') { [void][IO.Directory]::CreateDirectory($Path,$acl) } else { [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Path),$acl) }
}
$local = [Environment]::GetFolderPath('LocalApplicationData')
if ($local -ne $env:LOCALAPPDATA -or $local -notmatch '^[a-z]:\\') { throw 'Use a local profile.' }
$parents = @()
for ($p = [IO.DirectoryInfo]::new($local).Parent; $p; $p = $p.Parent) { $parents = @($p) + $parents }
foreach ($p in $parents) {
  $scope = if ($p.Parent) { 'ancestor' } else { 'volume' }
  Assert-Private $p.FullName $true $scope
}
Assert-Private $local $true
function Get-Response($Url) {
  $request = [Net.HttpWebRequest]::Create($Url)
  $request.AllowAutoRedirect = $false
  $request.Timeout = 30000
  $request.ReadWriteTimeout = 30000
  $request.GetResponse()
}
function Get-Asset($Url, $Path, [int]$Size) {
  $tls = [Net.ServicePointManager]::SecurityProtocol
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $redirect = Get-Response $Url
    try { $target = $redirect.Headers['Location'] } finally { $redirect.Close() }
    if ($target -notmatch '^https://release-assets\.githubusercontent\.com/') { throw 'Untrusted release redirect.' }
    $response = Get-Response $target
    try {
      if ($response.StatusCode -ne 200 -or $response.ContentLength -ne $Size) { throw 'Unexpected release size.' }
      $source = $response.GetResponseStream()
      $stream = [IO.File]::Open($Path, 'CreateNew', 'Write')
      try {
        $buffer = [byte[]]::new(65536)
        while ($Size -gt 0) {
          $n = $source.Read($buffer,0,[Math]::Min($Size,$buffer.Length))
          if (!$n) { throw 'Truncated release file.' }
          $stream.Write($buffer,0,$n)
          $Size -= $n
        }
        if ($source.ReadByte() -ne -1) { throw 'Oversized release file.' }
      } finally { $stream.Dispose() }
    } finally { $response.Close() }
  } finally { [Net.ServicePointManager]::SecurityProtocol = $tls }
}
