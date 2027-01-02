<#
.SYNOPSIS
  Haive one-line installer for Windows (RUN-IT).

.DESCRIPTION
  Installs a PUBLISHED release: fetches a versioned compose bundle, generates this install's own
  secrets, pulls images and boots the stack. Builds nothing and clones nothing.
  A non-public channel requires an explicit -Version <v>; latest defaults to public only.

  Windows needs Docker Desktop and NOTHING ELSE. Docker Desktop uses WSL2 as its engine, but that
  is its plumbing, not a requirement on your shell: `docker` and `docker compose` answer natively
  from PowerShell and no WSL distro is involved. (Building Haive FROM SOURCE is a different job
  and does require WSL2 — see AGENTS.md. This script never builds.)

.EXAMPLE
  irm https://raw.githubusercontent.com/martinambrus/haive/main/install/install.ps1 | iex

.EXAMPLE
  .\install.ps1 -Version 0.1.4 -Dir C:\haive
#>
[CmdletBinding(PositionalBinding=$false)]
param(
  [string]$Version,
  [string]$Dir,
  [string]$InstallId,
  [string]$Channel = 'public',
  [Alias('channel-registry')][string]$ChannelRegistry = 'ghcr.io/martinambrus',
  [Alias('registry-user')][string]$RegistryUser,
  [switch]$Check,
  [switch]$Force,
  [switch]$NoStart,
  [Parameter(ValueFromRemainingArguments=$true)][string[]]$Options
)

$ErrorActionPreference = 'Stop'

<#
Run a native command without letting its stderr become a terminating error.

Under `$ErrorActionPreference = 'Stop'` PowerShell turns ANY stderr output from a native
executable into a NativeCommandError and aborts the script - even when the command succeeds.
MEASURED: `docker info` prints "WARNING: No blkio throttle.read_bps_device support" on this
machine and exit 0, and the installer died in preflight on a healthy Docker Desktop.

Returns the exit code and leaves output on the caller's terms. Every native call in this script
goes through here; `$ErrorActionPreference` stays Stop for real PowerShell errors.
#>
function Invoke-Native {
  param([Parameter(Mandatory)][string]$Exe, [string[]]$Arguments = @(), [switch]$Capture)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Capture) { $out = & $Exe @Arguments 2>&1 | Out-String }
    else          { & $Exe @Arguments 2>&1 | Out-Null; $out = '' }
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $out }
  } finally { $ErrorActionPreference = $prev }
}

# Piped through `iex` there are no parameters, so the same options are readable from the
# environment. `$env:HAIVE_INSTALL_VERSION='0.1.4'; irm ... | iex` works exactly like -Version.
if (-not $Version -and $env:HAIVE_INSTALL_VERSION) { $Version = $env:HAIVE_INSTALL_VERSION }
if (-not $Dir     -and $env:HAIVE_INSTALL_DIR)     { $Dir     = $env:HAIVE_INSTALL_DIR }
if (-not $Check   -and $env:HAIVE_INSTALL_CHECK)   { $Check   = $true }
if (-not $InstallId -and $env:HAIVE_INSTALL_ID)    { $InstallId = $env:HAIVE_INSTALL_ID }

$Repo             = if ($env:HAIVE_REPO) { $env:HAIVE_REPO } else { 'martinambrus/haive' }
$RegistryDefault  = 'ghcr.io/martinambrus'
$Raw              = "https://raw.githubusercontent.com/$Repo"
$Releases         = "https://github.com/$Repo/releases/download"
$ApiBase          = "https://api.github.com/repos/$Repo"

function Write-Step($m) { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }
function Write-Note($m) { Write-Host "  $m" }
function Write-Warn($m) { Write-Host "warning: $m" -ForegroundColor Yellow }
function Die($m) { Write-Host "error: $m" -ForegroundColor Red; exit 1 }

# PowerShell does not bind GNU --options as named parameters. Accept the same
# spellings as install.sh as well as the native -Channel / -ChannelRegistry form.
$positionalNames = @('Version', 'Dir', 'InstallId', 'Channel')
$boundOptions = @{}
foreach ($name in $PSBoundParameters.Keys) { $boundOptions[$name] = $true }
for ($i = 0; $i -lt $Options.Count; $i++) {
  $target = $null
  switch -CaseSensitive ($Options[$i]) {
    '--version' { $target = 'Version' }
    '--dir' { $target = 'Dir' }
    '--install-id' { $target = 'InstallId' }
    '--channel' { $target = 'Channel' }
    '--channel-registry' { $target = 'ChannelRegistry' }
    '--registry-user' { $target = 'RegistryUser' }
    '--check' { $Check = $true }
    '--force' { $Force = $true }
    '--no-start' { $NoStart = $true }
    default {
      # Preserve the base's positional order, skipping slots already supplied by name.
      $positionalName = $positionalNames | Where-Object { -not $boundOptions.ContainsKey($_) } | Select-Object -First 1
      if ($positionalName -and -not $Options[$i].StartsWith('-')) {
        Set-Variable -Name $positionalName -Value $Options[$i]
        $boundOptions[$positionalName] = $true
      } else { Die "unknown option: $($Options[$i])" }
    }
  }
  if ($target) {
    $option = $Options[$i]
    $i++
    if ($i -ge $Options.Count -or -not $Options[$i]) { Die "$option needs a value" }
    Set-Variable -Name $target -Value $Options[$i]
    $boundOptions[$target] = $true
  }
}

if ($Channel -cne 'public') {
  Set-PSDebug -Off
  $script:RegistryToken = $env:HAIVE_REGISTRY_TOKEN
  Remove-Item Env:HAIVE_REGISTRY_TOKEN -ErrorAction SilentlyContinue
}

# Match scripts/build-channel.mjs CHANNEL and PREFIX before contacting any registry.
if ($Channel -cnotmatch '\A[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\z') { Die "invalid -Channel (use 1-32 lowercase letters, digits or dashes; start and end with a letter or digit)" }
if ($ChannelRegistry -cnotmatch '\A[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*\z') { Die "invalid -ChannelRegistry (use a registry host and optional repository prefix, without a scheme)" }

if ($Channel -cne 'public' -and (-not $Version -or $Version -in @('latest', 'next'))) {
  Die 'channel installs require an explicit -Version <v>; latest and next are public release aliases'
}

# ── Preflight ────────────────────────────────────────────────────────────────
# Prerequisites are CHECKED, never installed. Docker Desktop is a GUI application with a licence
# agreement that is commercial above a company-size threshold; nobody can accept that on the
# user's behalf, and a script that tried would be doing something worse than failing.

function Test-Preflight {
  Write-Step "Checking prerequisites"
  $ok = $true

  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Write-Host "Missing: docker"
    Write-Host "  Install Docker Desktop: https://docs.docker.com/desktop/install/windows-install/"
    $ok = $false
  } else {
    Write-Note "docker            found"
    # `docker info` is the only check that proves the ENGINE is up. Docker Desktop installs the
    # CLI whether or not the VM is running, so presence of the binary proves nothing.
    if ((Invoke-Native docker @('info')).ExitCode -ne 0) {
      Write-Host "Missing: a reachable Docker daemon"
      Write-Host "  Docker Desktop is installed but not running. Start it from the Start menu and"
      Write-Host "  wait for the whale icon to stop animating, then re-run this."
      $ok = $false
    } else {
      Write-Note "docker daemon     reachable"
    }
  }

  if ($ok) {
    if ((Invoke-Native docker @('compose','version')).ExitCode -ne 0) {
      Write-Host "Missing: Docker Compose v2"
      Write-Host "  'docker compose' (with a space) is required. Update Docker Desktop."
      $ok = $false
    } else {
      Write-Note "docker compose    $((Invoke-Native docker @('compose','version','--short') -Capture).Output.Trim())"
    }
  }

  # Linux containers, not Windows containers: every image in the stack is a Linux image, and in
  # Windows-container mode the pull fails with a manifest error that names no cause.
  if ($ok) {
    $os = (Invoke-Native docker @('version','--format','{{.Server.Os}}') -Capture).Output.Trim()
    if ($os -and $os -ne 'linux') {
      Write-Host "Docker Desktop is in $os-container mode."
      Write-Host "  Haive's images are Linux images. Right-click the Docker tray icon and choose"
      Write-Host "  'Switch to Linux containers', then re-run this."
      $ok = $false
    } elseif ($os) {
      Write-Note "container mode    $os"
    }
  }

  $mem = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
  if ($mem -gt 0) {
    if ($mem -lt 8) {
      Write-Warn "this machine has $mem GB RAM. Haive budgets agents and runtimes against roughly 70% of it, so expect one agent at a time. 16 GB or more is comfortable."
    } else {
      Write-Note "memory            $mem GB"
    }
  }

  if (-not $ok) { Die "prerequisites are missing (see above). Nothing was changed." }
  Write-Host ""
  Write-Host "Ready to install."
}

# ── Version resolution ───────────────────────────────────────────────────────
# An alias is resolved to a concrete version BEFORE anything is written, so an install cannot
# drift onto a moving tag and silently upgrade itself on the next `docker compose up`.

function Resolve-HaiveVersion([string]$want) {
  if (-not $want -or $want -eq 'latest') {
    $status = ''
    try {
      $tag = (Invoke-RestMethod "$ApiBase/releases/latest").tag_name
      if ($tag) { return $tag }
    } catch {
      if ($_.Exception.Response) { $status = " The API answered HTTP $([int]$_.Exception.Response.StatusCode)." }
    }
    # The web page is not under the API's limit, and redirects to .../releases/tag/<tag>.
    try {
      $response = (Invoke-WebRequest "https://github.com/$Repo/releases/latest" -Method Head -UseBasicParsing).BaseResponse
      # Windows PowerShell 5.1 and PowerShell 7 expose the final address differently.
      $url = if ($response.ResponseUri) { $response.ResponseUri } else { $response.RequestMessage.RequestUri }
      if ("$url" -cmatch '/releases/tag/([^/\s]+)$') { return $Matches[1] }
    } catch { }
    Die "could not resolve the latest release from GitHub.$status GitHub allows 60 anonymous API requests an hour per address. Check your network, or pass -Version <v>."
  }
  if ($want -eq 'next') {
    # Windows PowerShell 5.1 returns an empty list as one object, whose [0] is $null, no error.
    try { $tag = (Invoke-RestMethod "$ApiBase/releases?per_page=1")[0].tag_name } catch { $tag = '' }
    if ($tag) { return $tag }
    Die "could not resolve a prerelease from GitHub. GitHub allows 60 anonymous API requests an hour per address. Check your network, or pass -Version <v>."
  }
  if ($want.StartsWith('v')) { return $want }
  return "v$want"
}

# Directory.CreateDirectory (and therefore New-Item) can succeed on a directory
# created concurrently. Use the OS primitive that fails if the name already exists.
function New-RegistryDirectory([string]$directory) {
  if ($env:OS -eq 'Windows_NT') {
    if (-not ('HaiveInstallerDirectory' -as [type])) {
      Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HaiveInstallerDirectory {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool CreateDirectory(string path, IntPtr securityAttributes);
}
'@
    }
    if (-not [HaiveInstallerDirectory]::CreateDirectory($directory, [IntPtr]::Zero)) { throw 'cannot exclusively create credential directory' }
  } elseif ((Invoke-Native mkdir @('-m', '700', $directory)).ExitCode -ne 0) { throw 'cannot exclusively create credential directory' }
}

# Reassert protection at the destination too: a cross-volume move may inherit its ACL.
function Protect-RegistryCredentials([string]$directory) {
  $config = Join-Path $directory 'config.json'
  if ($env:OS -eq 'Windows_NT') {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    Set-Acl -LiteralPath $directory -AclObject $acl
    if (Test-Path -LiteralPath $config) {
      $fileAcl = New-Object System.Security.AccessControl.FileSecurity
      $fileAcl.SetAccessRuleProtection($true, $false)
      $fileAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($user, 'FullControl', 'Allow')))
      Set-Acl -LiteralPath $config -AclObject $fileAcl
    }
  } else {
    if ((Invoke-Native chmod @('700', $directory)).ExitCode -ne 0) { throw 'cannot protect registry credentials' }
    if (Test-Path -LiteralPath $config) {
      if ((Invoke-Native chmod @('600', $config)).ExitCode -ne 0) { throw 'cannot protect registry credentials' }
    }
  }
}

# Validate JSON grammar before ConvertFrom-Json, whose accepted extensions and
# pipeline array unwrapping differ between PowerShell versions. Keep the shell
# reader's object root, key restrictions and 64-level nesting limit on PS 5.1 too.
function Assert-ManifestKeys([string]$json) {
  $reader = @{
    pos = 0
    literal = [regex]::new('\G(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)', [Text.RegularExpressions.RegexOptions]::CultureInvariant, [TimeSpan]::FromSeconds(2))
  }
  function Skip-JsonSpace {
    while ($reader.pos -lt $json.Length -and " `t`r`n".Contains([string]$json[$reader.pos])) { $reader.pos++ }
  }
  function Read-JsonString {
    if ($reader.pos -ge $json.Length -or $json[$reader.pos] -cne '"') { throw 'expected JSON string' }
    $start = $reader.pos
    $reader.pos++
    while ($reader.pos -lt $json.Length) {
      $c = $json[$reader.pos]
      $reader.pos++
      if ($c -ceq '"') { return $json.Substring($start, $reader.pos - $start) }
      if ([int]$c -lt 32 -or [int]$c -eq 127) { throw 'invalid JSON control character' }
      if ($c -ceq '\') {
        if ($reader.pos -ge $json.Length) { throw 'incomplete JSON escape' }
        $escape = $json[$reader.pos]
        $reader.pos++
        if ($escape -ceq 'u') {
          if ($reader.pos + 4 -gt $json.Length -or $json.Substring($reader.pos, 4) -cnotmatch '\A[0-9a-fA-F]{4}\z') { throw 'invalid JSON unicode escape' }
          $reader.pos += 4
        } elseif (-not '"\/bfnrt'.Contains([string]$escape)) { throw 'invalid JSON escape' }
      }
    }
    throw 'unclosed JSON string'
  }
  function Read-JsonValue([int]$depth, [string]$path) {
    if ($depth -gt 64) { throw 'JSON nesting exceeds 64' }
    Skip-JsonSpace
    if ($reader.pos -ge $json.Length) { throw 'missing JSON value' }
    $c = $json[$reader.pos]
    if ($c -ceq '{' -or $c -ceq '[') {
      $object = $c -ceq '{'
      $close = if ($object) { '}' } else { ']' }
      $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
      $reader.pos++
      Skip-JsonSpace
      if ($reader.pos -lt $json.Length -and $json[$reader.pos] -ceq $close) { $reader.pos++; return }
      while ($true) {
        if ($object) {
          Skip-JsonSpace
          $key = Read-JsonString
          if ($key.Contains('\') -or $key.Contains('/') -or -not $seen.Add($key)) { throw 'invalid channel manifest object key' }
          Skip-JsonSpace
          if ($reader.pos -ge $json.Length -or $json[$reader.pos] -cne ':') { throw 'missing JSON colon' }
          $reader.pos++
        }
        $childPath = if ($object) { $path + '/' + $key.Substring(1, $key.Length - 2) } else { $path + '/[]' }
        Read-JsonValue ($depth + 1) $childPath
        Skip-JsonSpace
        if ($reader.pos -ge $json.Length) { throw 'unclosed JSON container' }
        $c = $json[$reader.pos]
        $reader.pos++
        if ($c -ceq $close) { return }
        if ($c -cne ',') { throw 'missing JSON comma' }
      }
    } elseif ($c -ceq '"') {
      $value = Read-JsonString
      if ($path -cin @('/channel', '/version', '/images/api', '/images/worker', '/images/web', '/images/builder') -and $value.Contains('\')) { throw 'escaped channel manifest selection or pin' }
    }
    else {
      $match = $reader.literal.Match($json, $reader.pos)
      if (-not $match.Success) { throw 'invalid JSON value' }
      $reader.pos += $match.Length
    }
  }
  Skip-JsonSpace
  if ($reader.pos -ge $json.Length -or $json[$reader.pos] -cne '{') { throw 'manifest must be a JSON object' }
  Read-JsonValue 0 ''
  Skip-JsonSpace
  if ($reader.pos -ne $json.Length) { throw 'trailing JSON content' }
}

# The same strict reader serves public downloads and authenticated channel images.
function Read-ReleaseManifest([string]$file) {
  $entry = Get-Item -LiteralPath $file -Force
  if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.Length -gt 1048576) { throw 'release manifest must be a regular file of at most 1 MiB' }
  $json = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($file))
  Assert-ManifestKeys $json
  $manifest = $json | ConvertFrom-Json
  if (@($manifest.PSObject.Properties.Name) -ccontains 'bundle') {
    $allowed = @('docker-compose.yml', 'docker-compose.run.yml', 'docker-compose.gpu.yml', 'docker-compose.vulkan.yml')
    if ($manifest.bundle -isnot [pscustomobject] -or @($manifest.bundle.PSObject.Properties.Name) -cnotcontains 'files' -or $manifest.bundle.files -isnot [pscustomobject]) { throw 'invalid release bundle files' }
    foreach ($name in @('docker-compose.yml', 'docker-compose.run.yml')) {
      if (@($manifest.bundle.files.PSObject.Properties.Name) -cnotcontains $name) { throw "release bundle is missing $name" }
    }
    foreach ($property in $manifest.bundle.files.PSObject.Properties) {
      if ($allowed -cnotcontains $property.Name -or $property.Value -isnot [string] -or $property.Value -cnotmatch '\Asha256:[0-9a-f]{64}\z') { throw "invalid release bundle hash: $($property.Name)" }
    }
    if (@($manifest.bundle.PSObject.Properties.Name) -ccontains 'scripts') {
      if ($manifest.bundle.scripts -isnot [pscustomobject] -or @($manifest.bundle.scripts.PSObject.Properties.Name) -cnotcontains 'files' -or $manifest.bundle.scripts.files -isnot [pscustomobject]) { throw 'invalid release bundle scripts' }
      foreach ($name in @('haive.ps1', 'uninstall.ps1')) {
        if (@($manifest.bundle.scripts.files.PSObject.Properties.Name) -cnotcontains $name -or $manifest.bundle.scripts.files.$name -isnot [string] -or $manifest.bundle.scripts.files.$name -cnotmatch '\Asha256:[0-9a-f]{64}\z') { throw "invalid release bundle script hash: $name" }
      }
    }
    if (@($manifest.PSObject.Properties.Name) -cnotcontains 'channel' -or @($manifest.PSObject.Properties.Name) -cnotcontains 'version' -or $manifest.channel -isnot [string] -or $manifest.version -isnot [string] -or $manifest.channel -cne $Channel -or $manifest.version -cne $pinned) { throw 'release bundle channel or version differs' }
  }
  return $manifest
}

# Stage credentials until verification succeeds; no failed manifest creates an install.
function Read-ChannelManifest {
  $scratch = Join-Path ([IO.Path]::GetTempPath()) ("haive-install-" + [guid]::NewGuid().ToString('N'))
  $script:ChannelScratch = $scratch
  $container = $null
  try {
    $null = New-Item -ItemType Directory -Path (Join-Path $scratch '.docker')
    Protect-RegistryCredentials $scratch
    Protect-RegistryCredentials (Join-Path $scratch '.docker')
    $userConfig = if ($env:DOCKER_CONFIG) { $env:DOCKER_CONFIG } else { Join-Path $HOME '.docker' }
    $script:ChannelContext = $null
    if (Test-Path -LiteralPath (Join-Path $userConfig 'config.json')) {
      $userSettings = [IO.File]::ReadAllText((Join-Path $userConfig 'config.json')) | ConvertFrom-Json
      if ($userSettings.currentContext -is [string]) { $script:ChannelContext = $userSettings.currentContext }
    }
    # Copy through links into real private files, never chmod/ACL the user store.
    function Copy-ContextTree([string]$source, [string]$destination) {
      $null = [IO.Directory]::CreateDirectory($destination)
      foreach ($entry in Get-ChildItem -LiteralPath $source -Force) {
        $target = Join-Path $destination $entry.Name
        if ($entry.PSIsContainer) { Copy-ContextTree $entry.FullName $target }
        else { [IO.File]::Copy($entry.FullName, $target, $true) }
      }
    }
    foreach ($name in @($env:DOCKER_CONTEXT, $script:ChannelContext) | Select-Object -Unique) {
      if (-not $name -or $name -ceq 'default') { continue }
      $sha = [Security.Cryptography.SHA256]::Create()
      try { $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($name)))).Replace('-', '').ToLowerInvariant() }
      finally { $sha.Dispose() }
      if ($hash -cnotmatch '\A[0-9a-f]{64}\z') { throw 'invalid selected Docker context hash' }
      if (-not (Test-Path -LiteralPath (Join-Path $userConfig "contexts/meta/$hash") -PathType Container)) { throw "selected Docker context $name has no metadata directory" }
      foreach ($kind in @('meta', 'tls')) {
        $source = Join-Path $userConfig "contexts/$kind/$hash"
        if (Test-Path -LiteralPath $source -PathType Container) {
          Copy-ContextTree $source (Join-Path $scratch ".docker/contexts/$kind/$hash")
        }
      }
    }
    $env:DOCKER_CONFIG = Join-Path $scratch '.docker'
    $server = ($ChannelRegistry -split '/')[0]
    # Prevent Docker auto-selecting a machine credential helper for an empty config.
    [IO.File]::WriteAllText((Join-Path $env:DOCKER_CONFIG 'config.json'), ('{"auths":{"' + $server + '":{"auth":"Og=="}}}'))
    if ($null -ne $script:ChannelContext) {
      $settings = [IO.File]::ReadAllText((Join-Path $env:DOCKER_CONFIG 'config.json')) | ConvertFrom-Json
      $settings | Add-Member -NotePropertyName currentContext -NotePropertyValue $script:ChannelContext
      [IO.File]::WriteAllText((Join-Path $env:DOCKER_CONFIG 'config.json'), ($settings | ConvertTo-Json -Depth 10 -Compress))
    }
    if (-not $RegistryUser) { throw '-RegistryUser is required for a channel install' }
    if (-not $script:RegistryToken) {
      $secure = Read-Host 'Registry token' -AsSecureString
      $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
      try { $script:RegistryToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
      finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $secure.Dispose() }
    }
    if (-not $script:RegistryToken) { throw 'registry token is empty' }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $script:RegistryToken | & docker login $server --username $RegistryUser --password-stdin 2>&1 | Out-Null
      $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $prev; $script:RegistryToken = $null }
    if ($code -ne 0) { throw 'registry login failed; check the registry user and token' }
    if ($env:OS -ne 'Windows_NT') {
      if ((Invoke-Native chmod @('600', (Join-Path $env:DOCKER_CONFIG 'config.json'))).ExitCode -ne 0) { throw 'cannot protect registry credentials' }
    }
    $image = "$ChannelRegistry/haive-$Channel-release:$pinned"
    if ((Invoke-Native docker @('pull', $image)).ExitCode -ne 0) { throw "could not pull channel release image $image" }
    $container = 'hi-manifest-' + [guid]::NewGuid().ToString('N')
    if ((Invoke-Native docker @('create', '--name', $container, $image, '/unused')).ExitCode -ne 0) { throw 'could not create the channel manifest container' }
    $file = Join-Path $scratch 'release.json'
    if ((Invoke-Native docker @('cp', "${container}:/release.json", $file)).ExitCode -ne 0) { throw 'could not read /release.json from the channel release image' }
    if ((Invoke-Native docker @('rm', '-f', $container)).ExitCode -ne 0) { throw "could not remove manifest container $container" }
    $container = $null
    try {
      $manifest = Read-ReleaseManifest $file
      foreach ($name in @('channel','version','images')) {
        if (@($manifest.PSObject.Properties.Name) -cnotcontains $name) { throw 'missing manifest key' }
      }
      if ($manifest.channel -isnot [string] -or $manifest.version -isnot [string] -or $manifest.channel -cne $Channel -or $manifest.version -cne $pinned) { throw 'channel or version differs' }
      foreach ($hostName in @('api','worker','web','builder')) {
        if (@($manifest.images.PSObject.Properties.Name) -cnotcontains $hostName) { throw 'missing image pin' }
        $pin = $manifest.images.$hostName
        $prefix = [regex]::Escape("$ChannelRegistry/haive-$Channel-$hostName@sha256:")
        if ($pin -isnot [string] -or $pin -cnotmatch "\A${prefix}[0-9a-f]{64}\z") { throw 'image pin differs' }
      }
    } catch { throw 'invalid channel manifest: channel, version and all image pins must match the requested registry release' }
    return $manifest
  } catch {
    Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
    throw
  } finally {
    if ($container -and (Invoke-Native docker @('rm','-f',$container)).ExitCode -ne 0) { Write-Warn "could not remove manifest container $container; run docker rm -f $container" }
    $script:RegistryToken = $null
  }
}

# ── Host ports ───────────────────────────────────────────────────────────────
# Probed, not assumed. The defaults collide in practice rather than in theory: Haive pins DDEV's
# global mailpit to 8025-8026, so a machine that has run a Haive-managed DDEV project already
# holds the default mailpit port, and a second Haive install collides on all three.
function Test-PortInUse([int]$port) {
  try {
    # The authority on Windows: it sees every listener, not only the containerised ones.
    if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
      if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { return $true }
    }
  } catch { }
  # Always also ask docker: Docker Desktop publishes a container port from its engine VM, which
  # the Windows listener table does not show, so a running Haive's ports looked free.
  $ports = (Invoke-Native docker @('ps','--format','{{.Ports}}') -Capture).Output
  # Only the range before the arrow occupies host ports. A single port is its own upper bound.
  foreach ($binding in [regex]::Matches($ports, '([0-9]+)(?:-([0-9]+))?->')) {
    $first = [int]$binding.Groups[1].Value
    $last = if ($binding.Groups[2].Success) { [int]$binding.Groups[2].Value } else { $first }
    if ($first -le $port -and $port -le $last) { return $true }
  }
  return $false
}

function Get-FreePort([int]$start) {
  for ($p = $start; $p -lt ($start + 50); $p++) {
    if (-not (Test-PortInUse $p)) { return $p }
  }
  Die "could not find a free port at or after $start after 50 tries. Free one, or install with -NoStart and set the port in .env."
}

function New-HexSecret([int]$bytes) {
  $b = New-Object byte[] $bytes
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  ($b | ForEach-Object { $_.ToString('x2') }) -join ''
}

function Get-Bundle([string]$url, [string]$dest) {
  try { Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing }
  catch { Die "could not download $url" }
}

# Validated here rather than at first use: it names Docker volumes and Postgres databases, and
# compose builds both `<id>-api` and `<id>_repos` from it without being able to convert between
# the conventions - so a `-` inside it would leave the two halves of one install disagreeing.
if (-not $InstallId) { $InstallId = 'haive' }
if ($InstallId -notmatch '^[a-z0-9][a-z0-9_]*$') {
  Die "-InstallId must be [a-z0-9_] starting with a letter or digit, and was '$InstallId'."
}

# An install id that already owns state on this machine is refused, and this is the guard that
# matters most. Postgres applies POSTGRES_PASSWORD only when it INITIALISES an empty data
# directory, so a fresh install pointed at an existing volume does not re-key it - MEASURED on
# Linux, the install failed with `password authentication failed` after silently adopting a
# postgres volume created months earlier by another stack. The failure is the lucky outcome: had
# the passwords matched, a "fresh install" would have come up on someone else's live database.
$volumeNames = (Invoke-Native docker @('volume','ls','--format','{{.Name}}') -Capture).Output -split "`r?`n"
$containerNames = (Invoke-Native docker @('ps','-a','--format','{{.Names}}') -Capture).Output -split "`r?`n"
$existingVolume = $volumeNames -contains "${InstallId}_postgres_data"
$existingApi    = $containerNames -contains "$InstallId-api"
if ($existingVolume -or $existingApi) {
  Die @"
an install named '$InstallId' already has data on this machine.
       Its Postgres volume (${InstallId}_postgres_data) or containers are still here, and a new
       install would come up on that existing database rather than a fresh one.
         - to run a SECOND Haive alongside it:   -InstallId <another-name>
         - to reinstall this one from scratch:   remove its volumes first (see uninstall.ps1)
         - to keep it and upgrade instead:       use the admin console's Maintenance page
"@
}

try {
Test-Preflight
if ($Check -and $Channel -ceq 'public') { Write-Host ""; Write-Host "-Check: nothing was installed."; exit 0 }

Write-Step "Resolving the release"
$tag    = Resolve-HaiveVersion $Version
$pinned = $tag -replace '^v', ''
Write-Note "requested         $(if ($Version) { $Version } else { 'latest' })"
Write-Note "resolved          $pinned  (tag $tag)"

# Verify the release EXISTS before generating a secret or pulling an image, so a typo costs
# nothing. Its manifest is the artefact an upgrade reads too.
if ($Channel -ceq 'public') {
  $script:ChannelScratch = Join-Path ([IO.Path]::GetTempPath()) ("haive-install-" + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $ChannelScratch
  $manifestFile = Join-Path $ChannelScratch 'release.json'
  try { Invoke-WebRequest -Uri "$Releases/$tag/release.json" -OutFile $manifestFile -UseBasicParsing }
  catch { Die "release $tag has no published manifest.`n       Check the version, or list what exists: https://github.com/$Repo/releases" }
}
if ($Check) {
  try { $null = Read-ChannelManifest }
  catch { Die $_.Exception.Message }
  finally { if ($ChannelScratch) { Remove-Item -LiteralPath $ChannelScratch -Recurse -Force -ErrorAction SilentlyContinue } }
  Write-Note "Channel           $Channel ($ChannelRegistry)"
  Write-Note "manifest          verified for $pinned"
  Write-Host "-Check: nothing was installed."
  exit 0
}
if ($Channel -ceq 'public') {
  $releaseManifest = Read-ReleaseManifest $manifestFile
  Write-Note "manifest          found"
}

if (-not $Dir) { $Dir = Join-Path $env:USERPROFILE $InstallId }
# Collapse relative and /./ segments before deriving the updater credential path.
$Dir = [System.IO.Path]::GetFullPath($Dir)

if ((Test-Path $Dir) -and (Get-ChildItem -Force $Dir | Measure-Object).Count -gt 0) {
  if (Test-Path (Join-Path $Dir '.env')) {
    Die @"
$Dir already holds a Haive install.
       The installer never upgrades: running an install command is not consent to migrate a live
       database, and none of the drain, snapshot or health-gate steps that make an upgrade safe
       happen here. Upgrade from the admin console's Maintenance page, or:
         cd $Dir; .\haive.ps1 upgrade -Version <v>
"@
  }
  if (-not $Force) { Die "$Dir is not empty. Pass -Force to install into it anyway." }
}

if ($Channel -cne 'public' -and (Get-Item -LiteralPath (Join-Path $Dir '.docker') -Force -ErrorAction SilentlyContinue)) {
  Die "$Dir/.docker already exists; choose a clean install directory"
}

if ($Channel -cne 'public') {
  # Docker Desktop accepts /c/... as a daemon bind path. The Linux updater requires an
  # absolute POSIX host path; local Windows docker calls still use the native directory.
  $channelHostDir = $Dir.Replace('\', '/').TrimEnd('/')
  if ($channelHostDir -match '^([A-Za-z]):/(.*)$') { $channelHostDir = '/' + $Matches[1].ToLowerInvariant() + '/' + $Matches[2] }
  if ($channelHostDir -cnotmatch '^/[a-zA-Z0-9_./ -]+$' -or $channelHostDir.Contains('..') -or $channelHostDir.Contains('//') -or $channelHostDir.EndsWith('/.')) { Die 'channel install directory must be a normalized absolute path using letters, digits, spaces, _, - and .' }
  try { $channelManifest = Read-ChannelManifest; $releaseManifest = $channelManifest }
  catch { Die $_.Exception.Message }
  Write-Note "manifest          verified for $pinned"
}

Write-Step "Writing the install to $Dir"
# Keep every download in scratch until all installed files have passed verification.
$bundleDir = Join-Path $ChannelScratch 'bundle'
$null = New-Item -ItemType Directory -Path $bundleDir

Get-Bundle "$Raw/$tag/docker-compose.yml"     (Join-Path $bundleDir 'docker-compose.yml')
Get-Bundle "$Raw/$tag/docker-compose.run.yml" (Join-Path $bundleDir 'docker-compose.run.yml')
# A release that declares its helper scripts ships them; otherwise they are generated below.
$scriptNames = @()
if (@($releaseManifest.PSObject.Properties.Name) -ccontains 'bundle' -and @($releaseManifest.bundle.PSObject.Properties.Name) -ccontains 'scripts') {
  # The repository name goes into .env and from there into the URL of a release manifest.
  $parts = $Repo.Split('/')
  if ($Repo -cnotmatch '\A[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\z' -or $parts -contains '.' -or $parts -contains '..') { Die "HAIVE_REPO must be owner/name, and was '$Repo'." }
  $scriptNames = @('haive.ps1', 'uninstall.ps1')
  foreach ($name in $scriptNames) { Get-Bundle "$Raw/$tag/install/static/$name" (Join-Path $bundleDir $name) }
}
# A release older than its installer may not pass the generated password to Mailpit; the
# summary then says the inbox is open rather than promise a login it does not have.
$mailLogin = if (Select-String -LiteralPath (Join-Path $bundleDir 'docker-compose.run.yml') -Pattern '^\s*MP_UI_AUTH:' -Quiet) {
  '(user haive, MAILPIT_UI_PASSWORD from .env)'
} else {
  '(no login in this release: anyone who can reach this port can read its mail)'
}
Write-Note "compose bundle    docker-compose.yml + docker-compose.run.yml"

# No GPU overlay on Windows. Docker Desktop can pass an NVIDIA GPU through on some setups, but the
# stack boots correctly on CPU either way and probing it here would be a claim this script has not
# measured. Ollama runs on CPU; that is a supported configuration, not a degraded one.
Write-Note "ollama            CPU"

$installedFiles = @('docker-compose.yml', 'docker-compose.run.yml')
$hasReleaseBundle = @($releaseManifest.PSObject.Properties.Name) -ccontains 'bundle'
if ($hasReleaseBundle) {
  $hashes = [ordered]@{}
  foreach ($name in $installedFiles) {
    $actual = 'sha256:' + (Get-FileHash -LiteralPath (Join-Path $bundleDir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $releaseManifest.bundle.files.$name) { Die "release bundle hash mismatch: $name; retry the installer; if it persists, report this release to its publisher" }
    $hashes[$name] = $actual
  }
  $record = [ordered]@{ version = $pinned; files = $hashes }
  if ($scriptNames) {
    $scriptHashes = [ordered]@{}
    foreach ($name in $scriptNames) {
      $actual = 'sha256:' + (Get-FileHash -LiteralPath (Join-Path $bundleDir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($actual -cne $releaseManifest.bundle.scripts.files.$name) { Die "release bundle hash mismatch: $name; retry the installer; if it persists, report this release to its publisher" }
      $scriptHashes[$name] = $actual
    }
    $record['scripts'] = $scriptHashes
  }
  $record = $record | ConvertTo-Json -Depth 10 -Compress
  [IO.File]::WriteAllText((Join-Path $bundleDir '.haive-bundle.json'), $record + "`n", (New-Object Text.UTF8Encoding($false)))
}
# Refuse known destination conflicts before placing any part of the bundle.
$placedFiles = @($installedFiles)
if ($hasReleaseBundle) { $placedFiles += '.haive-bundle.json' }
foreach ($name in ($placedFiles + @('.env', 'haive.ps1', 'uninstall.ps1'))) {
  if ([IO.Directory]::Exists((Join-Path $Dir $name))) { throw "bundle destination is a directory: $name" }
}
# Generate and validate secrets before the first destination write too.
if (-not (Test-Path (Join-Path $Dir '.env'))) {
  $key  = New-HexSecret 32
  $jwt  = New-HexSecret 32
  $pgpw = New-HexSecret 16
  $mailpitUiPassword = New-HexSecret 24
  if (-not $key -or -not $jwt -or -not $pgpw -or -not $mailpitUiPassword) { Die "could not generate secrets. Nothing was installed." }
}
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'snapshots') | Out-Null
Push-Location $Dir
# Stage on the destination filesystem. Rename replaces a link instead of writing through it.
$bundleStage = Join-Path $Dir ('.haive-install.' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $bundleStage
function Place-BundleFile([string]$name) {
  $destination = Join-Path $Dir $name
  if ([IO.Directory]::Exists($destination)) { throw "bundle destination is a directory: $name" }
  Move-Item -LiteralPath (Join-Path $bundleStage $name) -Destination $destination -Force
}
# The scripts are staged with the compose files: a channel install removes scratch before placing them.
foreach ($name in ($installedFiles + $scriptNames)) {
  Copy-Item -LiteralPath (Join-Path $bundleDir $name) -Destination (Join-Path $bundleStage $name)
}
if ($hasReleaseBundle) {
  $recordPath = Join-Path $bundleStage '.haive-bundle.json'
  Copy-Item -LiteralPath (Join-Path $bundleDir '.haive-bundle.json') -Destination $recordPath
  # Windows inherits the install directory's ACL; POSIX installs match the updater's owner and mode.
  if ($env:OS -ne 'Windows_NT') {
    $owner = Invoke-Native stat @('-c', '%u:%g', $Dir) -Capture
    if ($owner.ExitCode -ne 0) { throw 'cannot read install directory owner' }
    $current = Invoke-Native stat @('-c', '%u:%g', $recordPath) -Capture
    if ($current.ExitCode -ne 0) { throw 'cannot read bundle record owner' }
    if ($current.Output.Trim() -cne $owner.Output.Trim()) {
      if ((Invoke-Native chown @($owner.Output.Trim(), $recordPath)).ExitCode -ne 0) {
        # Some shares reject chown even when ownership already matches.
        $current = Invoke-Native stat @('-c', '%u:%g', $recordPath) -Capture
        if ($current.ExitCode -ne 0 -or $current.Output.Trim() -cne $owner.Output.Trim()) { throw 'cannot set bundle record owner; use an install directory whose ownership you can preserve' }
      }
    }
    if ((Invoke-Native chmod @('644', $recordPath)).ExitCode -ne 0) { throw 'cannot set bundle record mode' }
  }
}
# Ownership checks can refuse too, so finish them before the first destination file changes.
foreach ($name in $placedFiles) { Place-BundleFile $name }
# This installer selects no GPU overlay, so none may be left for a later helper or upgrade to pick up.
if ($scriptNames) {
  foreach ($name in @('docker-compose.gpu.yml', 'docker-compose.vulkan.yml')) {
    $overlay = Join-Path $Dir $name
    if (Test-Path -LiteralPath $overlay -PathType Leaf) { Remove-Item -LiteralPath $overlay -Force }
  }
}

$webPort     = Get-FreePort 3000
$apiPort     = Get-FreePort ($webPort + 1)
$mailpitPort = Get-FreePort 8025
Write-Note "ports             web $webPort, api $apiPort, mail $mailpitPort"

$envPath = Join-Path $Dir '.env'
$channelEnvCreated = $false
if (-not (Test-Path $envPath)) {
  # HOST_REPO_ROOT is written EXPLICITLY and this is the one Windows-specific hard requirement.
  # docker-compose.yml defaults that mount to ${HOME}, and PowerShell does not set HOME as an
  # ENVIRONMENT variable ($HOME is a shell variable, which Compose cannot see). MEASURED: the
  # default then fails the stack outright with
  #   The "HOME" variable is not set. Defaulting to a blank string.
  #   invalid spec: :/host-fs:ro: empty section between colons
  # Both `C:\Users\x` and `/c/Users/x` are accepted by Docker Desktop; the native form is written
  # because that is what was verified to list the directory's real contents from a container.
  $lines = @(
    "# Haive install - generated $(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssZ')"
    "# Keep this file. CONFIG_ENCRYPTION_KEY is the master key for every secret this install"
    "# stores; lose it and stored credentials cannot be decrypted."
    ""
    "HAIVE_VERSION=$pinned"
    "HAIVE_REGISTRY=$RegistryDefault"
    ""
    "# Names every container, volume, network and database this install owns. Two installs on one"
    "# machine need two ids, or the second silently mounts the first one's cloned repositories."
    "HAIVE_INSTALL_ID=$InstallId"
    "COMPOSE_PROJECT_NAME=$InstallId"
    ""
    "CONFIG_ENCRYPTION_KEY=$key"
    "JWT_SECRET=$jwt"
    "POSTGRES_PASSWORD=$pgpw"
    "# Mailpit UI login, user haive."
    "MAILPIT_UI_PASSWORD=$mailpitUiPassword"
    ""
    "HAIVE_WEB_PORT=$webPort"
    "HAIVE_API_PORT=$apiPort"
    "HAIVE_MAILPIT_PORT=$mailpitPort"
    ""
    "HOST_REPO_ROOT=$env:USERPROFILE"
    "HAIVE_INSTALL_DIR_HOST=$Dir"
  )
  if ($Channel -cne 'public') {
    $lines = @($lines | ForEach-Object { if ($_ -like 'HAIVE_INSTALL_DIR_HOST=*') { "HAIVE_INSTALL_DIR_HOST=$channelHostDir" } else { $_ } })
    $lines += @('', "HAIVE_CHANNEL=$Channel", "HAIVE_CHANNEL_REGISTRY=$ChannelRegistry", "DOCKER_CONFIG=$channelHostDir/.docker", "HAIVE_API_IMAGE=$($channelManifest.images.api)", "HAIVE_WORKER_IMAGE=$($channelManifest.images.worker)", "HAIVE_WEB_IMAGE=$($channelManifest.images.web)")
  }
  # LF, not CRLF, and written without a BOM: compose reads this file itself and a stray carriage
  # return lands inside the VALUE of the last variable on every line.
  if ($scriptNames) { $lines += "HAIVE_REPO=$Repo" }
  if ($Channel -cne 'public') { $channelEnvCreated = $true }
  [System.IO.File]::WriteAllText((Join-Path $bundleStage '.env'), ($lines -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Place-BundleFile '.env'
  Write-Note "secrets           generated (.env)"
}

if ($Channel -cne 'public') {
  $claimed = $false
  $channelPlaced = $false
  $credentialDir = Join-Path $Dir '.docker'
  try {
    # Exclusively claim the name before moving any credential into the install.
    try { New-RegistryDirectory $credentialDir }
    catch { throw "$Dir/.docker already exists or cannot be created; choose a clean install directory" }
    $claimed = $true
    Protect-RegistryCredentials $credentialDir
    # Keep both environment and config selections for install-time compose and
    # the host helper. Scratch already holds only the selected contexts.
    if (-not $script:ChannelContext -or $script:ChannelContext -ceq 'default') {
      $settings = [IO.File]::ReadAllText((Join-Path $env:DOCKER_CONFIG 'config.json')) | ConvertFrom-Json
      $settings.PSObject.Properties.Remove('currentContext')
      [IO.File]::WriteAllText((Join-Path $env:DOCKER_CONFIG 'config.json'), ($settings | ConvertTo-Json -Depth 10 -Compress))
    }
    foreach ($entry in Get-ChildItem -LiteralPath (Join-Path $ChannelScratch '.docker') -Force) {
      Move-Item -LiteralPath $entry.FullName -Destination (Join-Path $credentialDir $entry.Name)
    }
    Protect-RegistryCredentials $credentialDir
    $channelPlaced = $true
  }
  finally { Remove-Item -LiteralPath $ChannelScratch -Recurse -Force }
  $env:DOCKER_CONFIG = Join-Path $Dir '.docker'
}

# ── Helper scripts ───────────────────────────────────────────────────────────

if ($scriptNames) {
  foreach ($name in $scriptNames) { Place-BundleFile $name }
} else {
# The generators stay unindented: a here-string is written out byte for byte.
$haivePs1 = @'
# Haive control script for this install. Generated by the installer.
[CmdletBinding(PositionalBinding=$false)]
param([Parameter(Position=0)][string]$Command = 'help', [string]$Version, [switch]$ForceDrain,
  [Parameter(ValueFromRemainingArguments=$true)][string[]]$RemainingArgs)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$files = @('-f','docker-compose.yml','-f','docker-compose.run.yml')

function Get-DotEnv {
  $h = @{}
  Get-Content .env | Where-Object { $_ -match '^\s*[^#].*=' } | ForEach-Object {
    $k,$v = $_ -split '=', 2; $h[$k.Trim()] = $v.Trim()
  }
  $h
}

switch ($Command) {
  'up'      { docker compose @files up -d; exit $LASTEXITCODE }
  'down'    { docker compose @files down; exit $LASTEXITCODE }
  'logs'    { docker compose @files logs -f; exit $LASTEXITCODE }
  'ps'      { docker compose @files ps; exit $LASTEXITCODE }
  'version' { $e = Get-DotEnv; Invoke-RestMethod "http://localhost:$($e['HAIVE_API_PORT'])/version" | ConvertTo-Json }
  'upgrade' {
    if (-not $Version) { Write-Host "usage: .\haive.ps1 upgrade -Version <v> [--replace-modified-bundle]"; Write-Host "For recovery, use -Version with the interrupted upgrade target (upgrade_runs.to_version in the interrupted run's journal record); it selects the updater image."; exit 2 }
    $e = Get-DotEnv
    $v = $Version -replace '^v',''
    # The updater runs OUTSIDE this compose project: a process cannot bring itself down and
    # survive to verify the result or roll it back.
    $dargs = @(
      'run','--rm','-it',
      '--network', "$($e['HAIVE_INSTALL_ID'])-network",
      '-v','/var/run/docker.sock:/var/run/docker.sock',
      '-v', "$($e['HAIVE_INSTALL_DIR_HOST']):/install",
      '-e', "COMPOSE_PROJECT_NAME=$($e['COMPOSE_PROJECT_NAME'])",
      '-e', "HAIVE_INSTALL_ID=$($e['HAIVE_INSTALL_ID'])",
      '-e', 'DATABASE_URL',
      '-e', 'REDIS_URL=redis://redis:6379',
      '-e', 'CONFIG_ENCRYPTION_KEY',
      "$($e['HAIVE_REGISTRY'])/haive-updater:$v",
      '--manifest', "https://github.com/martinambrus/haive/releases/download/v$v/release.json",
      '--install-dir','/install',
      '--registry', $e['HAIVE_REGISTRY'],
      '--postgres-volume', "$($e['COMPOSE_PROJECT_NAME'])_postgres_data",
      '--snapshot-host-dir', "$($e['HAIVE_INSTALL_DIR_HOST'])/snapshots"
    )
    if ($ForceDrain) { $dargs += '--force' }
    if ($RemainingArgs.Count -gt 0) { $dargs += $RemainingArgs }
    $previousDatabaseUrl = $env:DATABASE_URL
    $previousEncryptionKey = $env:CONFIG_ENCRYPTION_KEY
    try {
      $env:DATABASE_URL = "postgres://haive:$($e['POSTGRES_PASSWORD'])@postgres:5432/haive"
      $env:CONFIG_ENCRYPTION_KEY = $e['CONFIG_ENCRYPTION_KEY']
      & docker @dargs
      # Without an explicit exit, `pwsh -File` reports 0 after a failed native command.
      $code = $LASTEXITCODE
    } finally {
      $env:DATABASE_URL = $previousDatabaseUrl
      $env:CONFIG_ENCRYPTION_KEY = $previousEncryptionKey
    }
    exit $code
  }
  default { Write-Host "usage: .\haive.ps1 up|down|logs|ps|version|upgrade -Version <v> [--replace-modified-bundle]" }
}
'@
if ($Channel -cne 'public') {
  $haivePs1 = $haivePs1.Replace('upgrade -Version <v> [--replace-modified-bundle]', 'upgrade -Version <v> [--replace-modified-bundle] [--change-channel <channel>]')
  $haivePs1 = $haivePs1.Replace('switch ($Command) {', @'
Remove-Item Env:HAIVE_REGISTRY_TOKEN -ErrorAction SilentlyContinue
$installEnv = Get-DotEnv
$env:DOCKER_CONFIG = $installEnv['DOCKER_CONFIG']
# /c/... is the daemon/updater path; Windows docker needs the native client path.
if ($env:OS -eq 'Windows_NT' -and $env:DOCKER_CONFIG -match '^/([a-z])/(.*)$') {
  $env:DOCKER_CONFIG = $Matches[1] + ':/' + $Matches[2]
}
switch ($Command) {
  'pull' { docker compose @files pull; exit $LASTEXITCODE }
'@)
  $haivePs1 = $haivePs1.Replace('      "$($e[''HAIVE_REGISTRY''])/haive-updater:$v",', @'
      '-e', 'DOCKER_HOST=unix:///var/run/docker.sock',
      '-e', 'DOCKER_CONFIG=/install/.docker',
      '-e', "HAIVE_INSTALL_DIR_HOST=$($e['HAIVE_INSTALL_DIR_HOST'])",
      "$($e['HAIVE_REGISTRY'])/haive-updater:$v",
'@)
  $haivePs1 = $haivePs1.Replace('      ''--manifest'', "https://github.com/martinambrus/haive/releases/download/v$v/release.json",', @'
      '--channel', $e['HAIVE_CHANNEL'],
      '--manifest-image', "$($e['HAIVE_CHANNEL_REGISTRY'])/haive-$($e['HAIVE_CHANNEL'])-release:$v",
      '--version', $v,
'@)
}
[System.IO.File]::WriteAllText((Join-Path $bundleStage 'haive.ps1'), $haivePs1, (New-Object System.Text.UTF8Encoding($false)))
Place-BundleFile 'haive.ps1'

# Uninstall deliberately does NOT use `down -v`. Five volumes in docker-compose.yml carry an
# explicit global name, so they are shared with any other Haive on this machine and `-v` would
# take another install's cloned repositories with it.
$uninstall = @'
<#
Remove THIS Haive install. Touches nothing that belongs to another install on this machine.

  .\uninstall.ps1            stack + this install's runtime data; your work is kept
  .\uninstall.ps1 -Purge     the above, plus repositories, credentials and built images
  .\uninstall.ps1 -Yes       skip the confirmation prompt
#>
# CmdletBinding makes an unknown switch an error: without it `-WhatIf -Yes` would remove for real.
[CmdletBinding()]
param([switch]$Purge, [switch]$Yes)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# Native commands write to stderr on success (docker's blkio warning is the usual one), and under
# ErrorActionPreference=Stop PowerShell turns that into a terminating error. Same helper, same
# reason, as the installer that generated this file.
function Invoke-Native {
  param([Parameter(Mandatory)][string]$Exe, [string[]]$Arguments = @(), [switch]$Capture)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Capture) { $out = & $Exe @Arguments 2>&1 | Out-String }
    else          { & $Exe @Arguments 2>&1 | Out-Null; $out = '' }
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $out }
  } finally { $ErrorActionPreference = $prev }
}
function Native-Lines([string]$Exe, [string[]]$Arguments) {
  (Invoke-Native $Exe $Arguments -Capture).Output -split "`r?`n" |
    ForEach-Object { $_.Trim() } | Where-Object { $_ }
}

# The names docker lists. A listing that fails is not an empty one: it is "unknown" ($unchecked).
$unchecked = $false
function Get-Listing([string[]]$Arguments) {
  $r = Invoke-Native docker $Arguments -Capture
  if ($r.ExitCode -ne 0) { $script:unchecked = $true; return @() }
  @($r.Output -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^\S+$' })
}

$env_ = @{}
Get-Content .env | Where-Object { $_ -match '^\s*[^#].*=' } | ForEach-Object {
  $k, $v = $_ -split '=', 2; $env_[$k.Trim()] = $v.Trim()
}
$id      = if ($env_['HAIVE_INSTALL_ID']) { $env_['HAIVE_INSTALL_ID'] } else { 'haive' }
$project = if ($env_['COMPOSE_PROJECT_NAME']) { $env_['COMPOSE_PROJECT_NAME'] } else { $id }

# Runtime state: recreated from scratch on the next install. Losing it loses no work.
$runtimeVolumes = @('postgres_data', 'redis_data', 'mailpit_data', 'ollama_data')
# Work: cloned repositories, uploaded bundles, CLI logins, the shared DDEV CA. Removed only under
# -Purge, because "uninstall the app" and "delete my repositories" are different intentions and
# only one of them is reversible.
$workVolumes = @('repos', 'bundles', 'wrappers', 'squid_configs', 'ddev_ca', 'npm_cache', 'ddev_registry_cache')
# Image repositories this install BUILT. Enumerated, never matched with an "$id-*" wildcard: on
# the default id that glob also matches haive-api, haive-worker and haive-web, which is what a
# source checkout's compose build is called - a wildcard purge would delete a developer's stack
# images from underneath them.
$imageRepos = @("$id-cli-sandbox", "$id-sandbox", "$id-ddev-runner")

# Without a daemon nothing can be removed, and nothing afterwards can be checked.
if ((-not (Get-Command docker -ErrorAction SilentlyContinue)) -or ((Invoke-Native docker @('info')).ExitCode -ne 0)) {
  Write-Host "Cannot reach the Docker daemon, so nothing of the Haive install '$id' was removed."
  Write-Host "Start Docker Desktop, then run this again."
  exit 1
}

Write-Host "Removing the Haive install '$id' (compose project $project)."
if ($Purge) {
  Write-Host "-Purge: cloned repositories, CLI credentials and built images will ALSO be removed."
} else {
  Write-Host "Your repositories and CLI logins will be KEPT. Re-run with -Purge to remove them too."
}
if (-not $Yes) {
  $reply = Read-Host "Type the install id to confirm"
  if ($reply -ne $id) { Write-Host "aborted."; exit 1 }
}

# An image can declare a volume compose mounts nothing on (Postgres: /var/lib/postgresql), and
# Docker then creates an unnamed one. Only a container says whose it is, so they are listed while
# the containers still exist. Not `down -v`: that also takes the shared, globally named volumes.
# A listing that fails is not an empty one: `down` would then remove the containers that name
# these volumes, and the closing check would never see them. So stop before anything is removed.
function Stop-Discovery([string]$What) {
  Write-Host "Could not list the containers of the Haive install '$id' ($What), so nothing was removed."
  Write-Host "Check that Docker is answering, then run this again."
  exit 1
}
function Split-Lines([string]$Text) { @($Text -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
$anonymousVolumes = @()
if ($Purge) {
  $mine = @()
  foreach ($filter in @("label=com.docker.compose.project=$project", "name=^$id-")) {
    $r = Invoke-Native docker @('ps', '-aq', '--filter', $filter) -Capture
    if ($r.ExitCode -ne 0) { Stop-Discovery "docker ps --filter $filter" }
    $mine += Split-Lines $r.Output
  }
  foreach ($c in @($mine | Sort-Object -Unique)) {
    $r = Invoke-Native docker @('inspect', $c, '--format', '{{range .Mounts}}{{println .Name}}{{end}}') -Capture
    if ($r.ExitCode -eq 0) {
      $anonymousVolumes += @(Split-Lines $r.Output | Where-Object { $_ -cmatch '^[0-9a-f]{64}$' })
      continue
    }
    # A container that ended between the listing and here (a task sandbox run with --rm) is not a
    # failure; one that still exists, or a daemon that stopped answering, is.
    $still = Invoke-Native docker @('ps', '-aq', '--filter', "id=$c") -Capture
    if ($still.ExitCode -ne 0 -or (Split-Lines $still.Output).Count -gt 0) { Stop-Discovery "docker inspect $c" }
  }
}

# `down` first, so compose STOPS its own services rather than having them killed underneath it.
# The work volumes survive a default uninstall and a worker can be mid-write to one of them.
$down = Invoke-Native docker @('compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.run.yml', 'down') -Capture
if ($down.ExitCode -ne 0) {
  Write-Host "  docker compose down failed; the check at the end lists what is left:"
  Write-Host $down.Output.TrimEnd()
}

# Containers the WORKER creates - per-task sandboxes, terminals, DDEV and app runners, the
# registry - are plain `docker run` and are NOT part of the compose project, so `down` neither
# stops them nor removes them. While one is attached the project network is still in use, which
# is why `down` reports "resource is still in use" and leaves the network behind.
$swept = 0
foreach ($c in @(Native-Lines docker @('ps', '-aq', '--filter', "name=^$id-"))) {
  if ((Invoke-Native docker @('rm', '-f', $c)).ExitCode -eq 0) { $swept++ }
}
if ($swept -gt 0) { Write-Host "  removed $swept container(s) outside the compose project" }

# Now nothing THIS install owns holds them. A network already gone is a silent no-op, but one that
# REFUSES is reported: something outside this install is still attached, and the closing
# "everything is gone" line would otherwise be a lie.
foreach ($n in (Native-Lines docker @('network', 'ls', '-q', '--filter', "name=^$id-"))) {
  $name = (Invoke-Native docker @('network', 'inspect', $n, '--format', '{{.Name}}') -Capture).Output.Trim()
  if (-not $name) { $name = $n }
  if ((Invoke-Native docker @('network', 'rm', $n)).ExitCode -eq 0) {
    Write-Host "  removed network $name"
  } else {
    $attached = (Invoke-Native docker @('network', 'inspect', $n, '--format', '{{range .Containers}}{{.Name}} {{end}}') -Capture).Output.Trim()
    Write-Host "  COULD NOT remove network $name - still attached: $(if ($attached) { $attached } else { 'unknown' })"
  }
}

# rm fails the same way for an absent volume and a held one, so only a volume that exists is tried.
function Remove-DockerVolume([string]$Name) {
  if ((Invoke-Native docker @('volume', 'inspect', $Name)).ExitCode -ne 0) { return }
  if ((Invoke-Native docker @('volume', 'rm', $Name)).ExitCode -eq 0) {
    Write-Host "  removed $Name"
  } else {
    $holders = @(Native-Lines docker @('ps', '-a', '--filter', "volume=$Name", '--format', '{{.Names}}')) -join ','
    Write-Host "  COULD NOT remove volume $Name - held by: $(if ($holders) { $holders } else { 'no container listed' })"
  }
}

foreach ($v in $runtimeVolumes) { Remove-DockerVolume "${project}_$v" }

if ($Purge) {
  foreach ($v in $workVolumes) { Remove-DockerVolume "${id}_$v" }
  # Per-task auth and IDE volumes are created at runtime, so they are found rather than listed.
  $runtime = @(Native-Lines docker @('volume', 'ls', '-q', '--filter', "name=^${id}_cli_auth_")) +
             @(Native-Lines docker @('volume', 'ls', '-q', '--filter', "name=^${id}_ide_"))
  foreach ($v in $runtime) { Remove-DockerVolume $v }
  foreach ($v in $anonymousVolumes) { Remove-DockerVolume $v }
  foreach ($repo in $imageRepos) {
    foreach ($img in (Native-Lines docker @('images', '-q', $repo) | Select-Object -Unique)) {
      if ((Invoke-Native docker @('rmi', '-f', $img)).ExitCode -eq 0) { Write-Host "  removed image $repo" }
    }
  }
  # Replicated environments are "<id>-env-<slug>", one repository per project, so they are matched
  # on the prefix rather than enumerated.
  foreach ($img in (Native-Lines docker @('images', '--format', '{{.Repository}}:{{.Tag}}') | Where-Object { $_ -like "$id-env-*" })) {
    if ((Invoke-Native docker @('rmi', '-f', $img)).ExitCode -eq 0) { Write-Host "  removed image $img" }
  }
} else {
  Write-Host ""
  Write-Host "Kept, because it holds your work rather than this install's runtime state:"
  if ((Invoke-Native docker @('info')).ExitCode -ne 0) {
    Write-Host "  (unknown: Docker stopped answering, so the volumes could not be listed)"
  } else {
    $kept = 0
    foreach ($v in $workVolumes) {
      if ((Invoke-Native docker @('volume', 'inspect', "${id}_$v")).ExitCode -eq 0) {
        Write-Host "  ${id}_$v"; $kept++
      }
    }
    $runtime = @(Native-Lines docker @('volume', 'ls', '-q', '--filter', "name=^${id}_cli_auth_")) +
               @(Native-Lines docker @('volume', 'ls', '-q', '--filter', "name=^${id}_ide_"))
    foreach ($v in $runtime) { Write-Host "  $v"; $kept++ }
    if ($kept -eq 0) { Write-Host "  (nothing - this install never cloned a repository or logged a CLI in)" }
  }
  Write-Host ""
  Write-Host "To remove those too, re-run:  .\uninstall.ps1 -Purge"
}

# One final look decides the closing message and the exit status; a listing that fails is "unknown", not empty.
$leftContainers = @(@(Get-Listing @('ps', '-a', '--filter', "name=^$id-", '--format', '{{.Names}}')) +
                    @(Get-Listing @('ps', '-a', '--filter', "label=com.docker.compose.project=$project", '--format', '{{.Names}}')) |
                    Sort-Object -Unique)
$leftNetworks = @(Get-Listing @('network', 'ls', '--filter', "name=^$id-", '--format', '{{.Name}}'))
$owned = @($runtimeVolumes | ForEach-Object { "${project}_$_" })
if ($Purge) { $owned += @($workVolumes | ForEach-Object { "${id}_$_" }) + $anonymousVolumes }
$leftVolumes = @(Get-Listing @('volume', 'ls', '-q') | Where-Object {
  ($owned -ccontains $_) -or ($Purge -and (($_ -clike "${id}_cli_auth_*") -or ($_ -clike "${id}_ide_*")))
})
$leftImages = @()
if ($Purge) {
  $leftImages = @(Get-Listing @('images', '--format', '{{.Repository}}:{{.Tag}}') | Where-Object {
    $repo = $_ -replace ':[^:]*$', ''
    ($imageRepos -ccontains $repo) -or ($repo -clike "$id-env-*")
  })
}

$shown = $false
function Show-Left([string]$Heading, [string[]]$Names, [string]$Command) {
  if (-not $Names) { return }
  if (-not $script:shown) { Write-Host "Still here, so this is NOT a clean uninstall:" }
  $script:shown = $true
  Write-Host "  $Heading"
  Write-Host "    $Command $($Names -join ' ')"
}
Write-Host ""
Show-Left 'containers' $leftContainers 'docker rm -f'
Show-Left 'networks' $leftNetworks 'docker network rm'
Show-Left 'volumes' $leftVolumes 'docker volume rm'
Show-Left 'images' $leftImages 'docker rmi -f'
if ($unchecked) { Write-Host "Docker stopped answering while this was checked, so more than the above may be left." }
if ($shown -or $unchecked) {
  Write-Host "Once that is dealt with, run this again with the same options to confirm."
  exit 1
}

if ($Purge) {
  Write-Host "Everything this install owned is gone."
  Write-Host "Delete this directory to finish:"
  Write-Host "  Remove-Item -Recurse -Force '$PSScriptRoot'"
} else {
  Write-Host "The stack is gone either way; delete this directory when you are done with it."
}
'@
if ($Channel -cne 'public') {
  $uninstall = $uninstall.Replace("`$ErrorActionPreference = 'Stop'", "`$ErrorActionPreference = 'Stop'`nRemove-Item Env:HAIVE_REGISTRY_TOKEN -ErrorAction SilentlyContinue")
  $uninstall = $uninstall.Replace('# `down` first', @'
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.docker')) {
  Remove-Item -LiteralPath (Join-Path $PSScriptRoot '.docker') -Recurse -Force
}

# `down` first
'@)
}
[System.IO.File]::WriteAllText((Join-Path $bundleStage 'uninstall.ps1'), $uninstall, (New-Object System.Text.UTF8Encoding($false)))
Place-BundleFile 'uninstall.ps1'
}
Remove-Item -LiteralPath $bundleStage -Force
$bundleStage = $null
Write-Note "helpers           .\haive.ps1, .\uninstall.ps1"

if ($NoStart) {
  Write-Host ""
  Write-Host "-NoStart: written but not booted. Start it with:  cd $Dir; .\haive.ps1 up"
  Pop-Location
  exit 0
}

# Both boot calls must use the .env for the install that passed the existing-data check.
# Restore the caller's environment even if the pull or start fails.
$previousId = $env:HAIVE_INSTALL_ID
$previousProject = $env:COMPOSE_PROJECT_NAME
$previousEnvFiles = $env:COMPOSE_ENV_FILES
$previousDisableEnvFile = $env:COMPOSE_DISABLE_ENV_FILE
try {
  $env:HAIVE_INSTALL_ID = $null
  $env:COMPOSE_PROJECT_NAME = $null
  $env:COMPOSE_ENV_FILES = $null
  $env:COMPOSE_DISABLE_ENV_FILE = $null

  Write-Step "Pulling images (this is the slow part)"
  $pull = Invoke-Native docker @('compose','-f','docker-compose.yml','-f','docker-compose.run.yml','pull','--quiet')
  if ($pull.ExitCode -ne 0) {
    Pop-Location
    Die @"
could not pull the images.
       Check your network and that the release exists, then retry - the install itself is
       written and complete:
         cd $Dir; .\haive.ps1 up
"@
  }

  Write-Step "Starting Haive"
  $up = Invoke-Native docker @('compose','-f','docker-compose.yml','-f','docker-compose.run.yml','up','-d') -Capture
  if ($up.ExitCode -ne 0) {
    Write-Host $up.Output
    Pop-Location
    # The install directory is COMPLETE by now, so this is a retry rather than a reinstall.
    Die @"
the stack did not start.
       The install is written and complete, so this is a retry, not a reinstall:
         cd $Dir; .\haive.ps1 up
       And to see why it failed:
         cd $Dir; .\haive.ps1 logs
"@
  }
} finally {
  $env:HAIVE_INSTALL_ID = $previousId
  $env:COMPOSE_PROJECT_NAME = $previousProject
  $env:COMPOSE_ENV_FILES = $previousEnvFiles
  $env:COMPOSE_DISABLE_ENV_FILE = $previousDisableEnvFile
}

Write-Step "Waiting for the API"
# 6 minutes, not 4. A FIRST boot initialises the Postgres data directory and applies the whole
# baseline before the api can answer, on a machine that has just finished pulling several images.
# The periodic note is not decoration: a silent multi-minute wait is indistinguishable from a hang,
# which is what makes someone kill an installer on a stack that was about to come up.
$port = $apiPort
$healthy = $false
for ($i = 1; $i -le 180; $i++) {
  try {
    Invoke-WebRequest -Uri "http://localhost:$port/health" -UseBasicParsing -TimeoutSec 3 | Out-Null
    $healthy = $true; break
  } catch {
    if ($i % 15 -eq 0) { Write-Note ("waiting           {0}s - a first boot initialises the database" -f ($i * 2)) }
    Start-Sleep -Seconds 2
  }
}
if (-not $healthy) {
  Pop-Location
  Die @"
the API did not answer within 6 minutes.
       The containers ARE running: the start step above succeeded, so this is a slow or stuck
       start rather than a failed install. Watch it:
         cd $Dir; .\haive.ps1 logs api
       And once it answers, open http://localhost:$webPort
"@
}
Write-Note "api               healthy"

Pop-Location
Write-Host ""
Write-Host "  Haive $pinned is running." -ForegroundColor Green
Write-Host ""
Write-Host "    Web       http://localhost:$webPort"
Write-Host "    API       http://localhost:$apiPort"
Write-Host "    Mail      http://localhost:$mailpitPort $mailLogin"
Write-Host "    Directory $Dir"
Write-Host "    Install   $InstallId"
Write-Host ""
Write-Host "  Manage it with .\haive.ps1 up|down|logs|ps|version|upgrade, remove it with .\uninstall.ps1."
Write-Host ""
Write-Host "  One thing you should know before you use it:" -ForegroundColor Yellow
Write-Host ""
Write-Host "    The Haive worker mounts the Docker socket, so it can create and destroy containers"
Write-Host "    on this machine. That is how it runs AI CLIs in sandboxes - and it is equivalent to"
Write-Host "    root on the host. Run Haive on a machine where that is acceptable."
Write-Host ""

} finally {
  # Pipeline cancellation skips catch, but still runs finally. Remove only names
  # this run created until credential placement has completed successfully.
  if ($Channel -cne 'public' -and -not $channelPlaced) {
    if ($claimed) { Remove-Item -LiteralPath $credentialDir -Recurse -Force -ErrorAction SilentlyContinue }
    if ($channelEnvCreated) { Remove-Item -LiteralPath $envPath -Force -ErrorAction SilentlyContinue }
  }
  if ($ChannelScratch) {
    Remove-Item -LiteralPath $ChannelScratch -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($bundleStage) {
    Remove-Item -LiteralPath $bundleStage -Recurse -Force -ErrorAction SilentlyContinue
  }
}
