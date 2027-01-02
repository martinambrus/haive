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
# reason, as install.ps1.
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

function Stop-Env([string]$Name, [string]$Why) {
  Write-Host "Cannot read $Name in .env as Docker Compose would ($Why). Nothing was changed."
  exit 1
}

# Each name .env assigns, with its text after `=`; a line Compose would read otherwise stops here.
function Get-DotEnv {
  $h = [System.Collections.Hashtable]::new([StringComparer]::Ordinal)
  $number = 0
  foreach ($line in [IO.File]::ReadAllText((Join-Path $PSScriptRoot '.env')) -split "`n") {
    $number++
    $line = ($line -replace '\r\z', '').TrimStart()
    if (-not $line -or $line[0] -eq '#') { continue }
    $line = $line -creplace '\Aexport\s+', ''
    if ($line -cnotmatch '\A([A-Za-z0-9_.-]+)\s*=\s*(.*)\z') {
      $name = $line -replace '[^A-Za-z0-9_.-].*\z', ''
      if (-not $name) { $name = 'a key' }
      Stop-Env $name "line $number is not KEY=value"
    }
    $name, $text = $Matches[1], $Matches[2]
    if ($text -match '\A["'']' -and $text -notmatch '\A(["''])(?:\\.|(?!\1)[^\\])*\1\s*(#.*)?\z') {
      Stop-Env $name "its quote does not close cleanly on line $number"
    }
    $h[$name] = $text
  }
  $h
}

# The value Compose reads for $Name; nothing when .env does not assign it.
function Read-Value($DotEnv, [string]$Name) {
  if (-not $DotEnv.ContainsKey($Name)) { return }
  $text = $DotEnv[$Name]
  if ($text.StartsWith('"')) {
    $value = $text.Substring(1).Split('"')[0]
    if ($value -match '[\\$]') { Stop-Env $Name 'a backslash or $ inside double quotes' }
  } elseif ($text.StartsWith("'")) {
    $value = $text.Substring(1).Split("'")[0]
    if ($value -match '(?<!\\)\\(\\\\)*\z') { Stop-Env $Name 'an escaped quote inside single quotes' }
  } else {
    $value = ($text -split ' #', 2)[0].TrimEnd()
    if ($value.Contains('$')) { Stop-Env $Name 'a $ outside single quotes' }
  }
  $value
}

$dotEnv = Get-DotEnv
$id = Read-Value $dotEnv 'HAIVE_INSTALL_ID'
if (-not $id) { $id = 'haive' }
$projectName = Read-Value $dotEnv 'COMPOSE_PROJECT_NAME'
$project = if ($projectName) { $projectName } else { $id }
# Only a channel install writes this key; its registry login is in .docker.
$channelInstall = $dotEnv.ContainsKey('HAIVE_CHANNEL_REGISTRY')
if ($channelInstall) { Remove-Item Env:HAIVE_REGISTRY_TOKEN -ErrorAction SilentlyContinue }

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

if ($channelInstall -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.docker'))) {
  Remove-Item -LiteralPath (Join-Path $PSScriptRoot '.docker') -Recurse -Force
}

# `down` first, so compose STOPS its own services rather than having them killed underneath it.
# The work volumes survive a default uninstall and a worker can be mid-write to one of them.
# Compose gives shell exports priority over the .env values the operator confirmed.
# Without a project in .env, give Compose our fallback before it picks the directory name.
# Restore the caller's environment because this script can run in an interactive session.
$previousId = $env:HAIVE_INSTALL_ID
$previousProject = $env:COMPOSE_PROJECT_NAME
$previousEnvFiles = $env:COMPOSE_ENV_FILES
$previousDisableEnvFile = $env:COMPOSE_DISABLE_ENV_FILE
$previousRegistry = $env:HAIVE_CHANNEL_REGISTRY
try {
  $env:HAIVE_INSTALL_ID = $null
  $env:COMPOSE_PROJECT_NAME = if ($projectName) { $null } else { $project }
  $env:COMPOSE_ENV_FILES = $null
  $env:COMPOSE_DISABLE_ENV_FILE = $null
  $env:HAIVE_CHANNEL_REGISTRY = $null
  $down = Invoke-Native docker @('compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.run.yml', 'down') -Capture
} finally {
  $env:HAIVE_INSTALL_ID = $previousId
  $env:COMPOSE_PROJECT_NAME = $previousProject
  $env:COMPOSE_ENV_FILES = $previousEnvFiles
  $env:COMPOSE_DISABLE_ENV_FILE = $previousDisableEnvFile
  $env:HAIVE_CHANNEL_REGISTRY = $previousRegistry
}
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
