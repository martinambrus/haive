# Haive control script for this install. Reads its settings from .env, beside it, when it runs.
param([string]$Command = 'help')
$RemainingArgs = $args
$ErrorActionPreference = 'Stop'
$files = @('-f','docker-compose.yml','-f','docker-compose.run.yml')

# Bind upgrade options only for upgrade. Otherwise PowerShell consumes Compose's -f as -ForceDrain.
function Get-UpgradeOptions {
  [CmdletBinding(PositionalBinding=$false)]
  param([string]$Version, [switch]$ForceDrain,
    [Parameter(ValueFromRemainingArguments=$true)][string[]]$RemainingArgs)
  $PSBoundParameters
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

function Get-InstallNetwork($DotEnv, $Id) {
  $network = Read-Value $DotEnv 'HAIVE_NETWORK'
  if ($network) { return $network }
  "$Id-network"
}

function Set-ProcessValue($Name, $Value) {
  if ($null -eq $Value) {
    Remove-Item -LiteralPath "Env:$Name" -ErrorAction SilentlyContinue
  } else {
    Set-Item -LiteralPath "Env:$Name" -Value $Value
  }
}

# A script shares its caller's process environment, even when Docker fails.
# A string array would join comma-separated service names into a single argument.
function Invoke-Docker($Settings, [object[]]$DockerArgs) {
  if ($isChannel) {
    $Settings['HAIVE_REGISTRY_TOKEN'] = $null
    $config = Read-Value $installEnv 'DOCKER_CONFIG'
    # /c/... is the daemon/updater path; Windows docker needs the native client path.
    if ($env:OS -eq 'Windows_NT' -and $config -match '^/([a-z])/(.*)$') {
      $config = $Matches[1] + ':/' + $Matches[2]
    }
    $Settings['DOCKER_CONFIG'] = $config
  }
  # Resolve the client before applying any channel settings that affect command lookup.
  $client = Get-Command docker
  $previous = [System.Collections.Hashtable]::new($envComparer)
  Push-Location -LiteralPath $PSScriptRoot
  try {
    foreach ($name in $Settings.psbase.Keys) {
      $previous[$name] = [Environment]::GetEnvironmentVariable($name)
      Set-ProcessValue $name $Settings[$name]
    }
    & $client @DockerArgs
    # Without an explicit exit, `pwsh -File` reports 0 after a failed native command.
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
    foreach ($name in $previous.psbase.Keys) {
      Set-ProcessValue $name $previous[$name]
    }
  }
  exit $code
}

function Invoke-Compose {
  # Compose prefers the caller's exports to .env, which could target a different install.
  $settings = [System.Collections.Hashtable]::new($envComparer)
  if ($isChannel) {
    foreach ($name in $installEnv.psbase.Keys) {
      # Match the sh helper so Compose reads unrelated values and the Docker client keeps its own settings.
      if ($name -cnotmatch '\A(HAIVE_[A-Za-z0-9_]*|POSTGRES_[A-Za-z0-9_]*|COMPOSE_PROJECT_NAME|CONFIG_ENCRYPTION_KEY|JWT_SECRET|DOCKER_CONFIG)\z') { continue }
      $settings[$name] = Read-Value $installEnv $name
    }
  }
  foreach ($name in 'HAIVE_INSTALL_ID', 'COMPOSE_PROJECT_NAME', 'HAIVE_REPO') {
    $settings[$name] = Read-Value $installEnv $name
  }
  $settings['COMPOSE_ENV_FILES'] = $null
  $settings['COMPOSE_DISABLE_ENV_FILE'] = $null
  Invoke-Docker $settings (@('compose') + $files + $args)
}

# Pass secrets through the child environment so they never appear on the command line.
function Invoke-Updater($DotEnv, [string[]]$DockerArgs) {
  $dbUser = Read-Value $DotEnv 'POSTGRES_USER'
  $dbName = Read-Value $DotEnv 'POSTGRES_DB'
  if (-not $dbUser) { $dbUser = 'haive' }
  if (-not $dbName) { $dbName = 'haive' }
  $password = Read-Value $DotEnv 'POSTGRES_PASSWORD'
  Invoke-Docker @{
    DATABASE_URL = "postgres://${dbUser}:${password}@postgres:5432/$dbName"
    CONFIG_ENCRYPTION_KEY = Read-Value $DotEnv 'CONFIG_ENCRYPTION_KEY'
  } $DockerArgs
}

$envComparer = [StringComparer]::Ordinal
if ($env:OS -eq 'Windows_NT') { $envComparer = [StringComparer]::OrdinalIgnoreCase }

# A channel install is one whose .env names a channel other than public.
$installEnv = @{}
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.env')) { $installEnv = Get-DotEnv }
$channel = Read-Value $installEnv 'HAIVE_CHANNEL'
$isChannel = $channel -and ($channel -cne 'public')
$changeUsage = ''
if ($isChannel) {
  $changeUsage = ' [--change-channel <channel>]'
}
$usage = "usage: .\haive.ps1 up|down|logs|ps|version|upgrade -Version <v> [--replace-modified-bundle]$changeUsage|recover-admin --email <addr> [--user-id <id>] [--force]"

switch ($Command) {
  'pull'    { if ($isChannel) { Invoke-Compose pull @RemainingArgs } else { Write-Host $usage; exit 2 } }
  'up'      { Invoke-Compose up -d @RemainingArgs }
  'down'    { Invoke-Compose down @RemainingArgs }
  'logs'    { Invoke-Compose logs -f @RemainingArgs }
  'ps'      { Invoke-Compose ps @RemainingArgs }
  'version' { $port = Read-Value (Get-DotEnv) 'HAIVE_API_PORT'; if (-not $port) { $port = '3001' }; Invoke-RestMethod "http://localhost:$port/version" | ConvertTo-Json }
  'recover-admin' {
    $dotEnv = Get-DotEnv
    $id = Read-Value $dotEnv 'HAIVE_INSTALL_ID'
    if (-not $id) { $id = 'haive' }
    $network = Get-InstallNetwork $dotEnv $id
    $registry = Read-Value $dotEnv 'HAIVE_REGISTRY'
    $v = (Read-Value $dotEnv 'HAIVE_VERSION') -creplace '^v',''
    if (-not $registry) { Write-Host 'Set HAIVE_REGISTRY in .env before running recover-admin.'; exit 1 }
    if (-not $v) { Write-Host 'Set HAIVE_VERSION in .env before running recover-admin.'; exit 1 }
    # The temporary password must never reach the container log.
    $dargs = @(
      'run','--rm','--log-driver','none','-i',
      '--network', $network,
      '-e', "HAIVE_INSTALL_ID=$id",
      '-e', 'DATABASE_URL',
      '-e', 'REDIS_URL=redis://redis:6379',
      '-e', 'CONFIG_ENCRYPTION_KEY',
      '--entrypoint', 'node',
      "$registry/haive-updater:$v",
      'packages/updater/dist/recover-admin-cli.js'
    )
    Invoke-Updater $dotEnv ($dargs + $RemainingArgs)
  }
  'upgrade' {
    $options = Get-UpgradeOptions @args
    $Version = $options.Version
    if (-not $Version) { Write-Host "usage: .\haive.ps1 upgrade -Version <v> [--replace-modified-bundle]$changeUsage"; Write-Host "For recovery, use -Version with the interrupted upgrade target (upgrade_runs.to_version in the interrupted run's journal record); it selects the updater image."; exit 2 }
    $dotEnv = Get-DotEnv
    $e = @{}
    foreach ($name in 'HAIVE_INSTALL_ID', 'COMPOSE_PROJECT_NAME', 'HAIVE_INSTALL_DIR_HOST', 'HAIVE_REGISTRY',
      'HAIVE_CHANNEL', 'HAIVE_CHANNEL_REGISTRY') {
      $e[$name] = Read-Value $dotEnv $name
    }
    # The defaults the compose files and the sh script use.
    if (-not $e['HAIVE_INSTALL_ID']) { $e['HAIVE_INSTALL_ID'] = 'haive' }
    if (-not $e['COMPOSE_PROJECT_NAME']) { $e['COMPOSE_PROJECT_NAME'] = $e['HAIVE_INSTALL_ID'] }
    $v = $Version -replace '^v',''
    if (-not $isChannel) {
      $repo = Read-Value $dotEnv 'HAIVE_REPO'
      if (-not $repo) { $repo = 'martinambrus/haive' }
      # owner/name and nothing else: it goes into the URL of the release manifest.
      $parts = $repo.Split('/')
      if ($repo -cnotmatch '\A[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\z' -or $parts -contains '.' -or $parts -contains '..') {
        Write-Host "HAIVE_REPO in .env must be owner/name, and was '$repo'."
        exit 1
      }
    }
    # The updater runs OUTSIDE this compose project: a process cannot bring itself down and
    # survive to verify the result or roll it back.
    $dargs = @('run','--rm')
    # docker refuses -t when stdin is not a terminal, and the updater reads no input.
    if (-not [Console]::IsInputRedirected) { $dargs += '-it' }
    # The updater starts its one-shot containers on HAIVE_NETWORK (else <id>-network), so it
    # must be told the network it was joined to.
    $network = Get-InstallNetwork $dotEnv $e['HAIVE_INSTALL_ID']
    $dargs += @(
      '--network', $network,
      '-v','/var/run/docker.sock:/var/run/docker.sock',
      '-v', "$($e['HAIVE_INSTALL_DIR_HOST']):/install",
      '-e', "COMPOSE_PROJECT_NAME=$($e['COMPOSE_PROJECT_NAME'])",
      '-e', "HAIVE_INSTALL_ID=$($e['HAIVE_INSTALL_ID'])",
      '-e', "HAIVE_NETWORK=$network",
      '-e', 'DATABASE_URL',
      '-e', 'REDIS_URL=redis://redis:6379',
      '-e', 'CONFIG_ENCRYPTION_KEY'
    )
    if ($isChannel) {
      $dargs += @(
        '-e', 'DOCKER_HOST=unix:///var/run/docker.sock',
        '-e', 'DOCKER_CONFIG=/install/.docker',
        '-e', "HAIVE_INSTALL_DIR_HOST=$($e['HAIVE_INSTALL_DIR_HOST'])"
      )
    }
    $dargs += "$($e['HAIVE_REGISTRY'])/haive-updater:$v"
    if ($isChannel) {
      $dargs += @(
        '--channel', $e['HAIVE_CHANNEL'],
        '--manifest-image', "$($e['HAIVE_CHANNEL_REGISTRY'])/haive-$($e['HAIVE_CHANNEL'])-release:$v",
        '--version', $v
      )
    } else {
      $dargs += @('--manifest', "https://github.com/$repo/releases/download/v$v/release.json")
    }
    $dargs += @(
      '--install-dir','/install',
      '--registry', $e['HAIVE_REGISTRY'],
      '--postgres-volume', "$($e['COMPOSE_PROJECT_NAME'])_postgres_data",
      '--snapshot-host-dir', "$($e['HAIVE_INSTALL_DIR_HOST'])/snapshots"
    )
    if ($options.ForceDrain) { $dargs += '--force' }
    if ($options.RemainingArgs.Count -gt 0) { $dargs += $options.RemainingArgs }
    Invoke-Updater $dotEnv $dargs
  }
  default { Write-Host $usage; exit 2 }
}
