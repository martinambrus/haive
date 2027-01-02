# Haive control script for this install. Reads its settings from .env, beside it, when it runs.
param([string]$Command = 'help')
$RemainingArgs = $args
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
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

# Pass secrets through the child environment so they never appear on the command line.
function Invoke-Updater($DotEnv, [string[]]$DockerArgs) {
  $dbUser = Read-Value $DotEnv 'POSTGRES_USER'
  $dbName = Read-Value $DotEnv 'POSTGRES_DB'
  if (-not $dbUser) { $dbUser = 'haive' }
  if (-not $dbName) { $dbName = 'haive' }
  $password = Read-Value $DotEnv 'POSTGRES_PASSWORD'
  $key = Read-Value $DotEnv 'CONFIG_ENCRYPTION_KEY'
  $previousDatabaseUrl = $env:DATABASE_URL
  $previousEncryptionKey = $env:CONFIG_ENCRYPTION_KEY
  try {
    $env:DATABASE_URL = "postgres://${dbUser}:${password}@postgres:5432/$dbName"
    $env:CONFIG_ENCRYPTION_KEY = $key
    & docker @DockerArgs
    # Without an explicit exit, `pwsh -File` reports 0 after a failed native command.
    $code = $LASTEXITCODE
  } finally {
    $env:DATABASE_URL = $previousDatabaseUrl
    $env:CONFIG_ENCRYPTION_KEY = $previousEncryptionKey
  }
  exit $code
}

# A channel install is one whose .env names a channel other than public.
$channel = ''
if (Test-Path -LiteralPath .env) {
  $channel = Read-Value (Get-DotEnv) 'HAIVE_CHANNEL'
}
$isChannel = $channel -and ($channel -cne 'public')
$changeUsage = ''
if ($isChannel) {
  $changeUsage = ' [--change-channel <channel>]'
  Remove-Item Env:HAIVE_REGISTRY_TOKEN -ErrorAction SilentlyContinue
  $installEnv = Get-DotEnv
  $env:DOCKER_CONFIG = Read-Value $installEnv 'DOCKER_CONFIG'
  # /c/... is the daemon/updater path; Windows docker needs the native client path.
  if ($env:OS -eq 'Windows_NT' -and $env:DOCKER_CONFIG -match '^/([a-z])/(.*)$') {
    $env:DOCKER_CONFIG = $Matches[1] + ':/' + $Matches[2]
  }
}
$usage = "usage: .\haive.ps1 up|down|logs|ps|version|upgrade -Version <v> [--replace-modified-bundle]$changeUsage|recover-admin --email <addr> [--user-id <id>] [--force]"

switch ($Command) {
  'pull'    { if ($isChannel) { docker compose @files pull @RemainingArgs; exit $LASTEXITCODE } else { Write-Host $usage } }
  'up'      { docker compose @files up -d @RemainingArgs; exit $LASTEXITCODE }
  'down'    { docker compose @files down @RemainingArgs; exit $LASTEXITCODE }
  'logs'    { docker compose @files logs -f @RemainingArgs; exit $LASTEXITCODE }
  'ps'      { docker compose @files ps @RemainingArgs; exit $LASTEXITCODE }
  'version' { $port = Read-Value (Get-DotEnv) 'HAIVE_API_PORT'; if (-not $port) { $port = '3001' }; Invoke-RestMethod "http://localhost:$port/version" | ConvertTo-Json }
  'recover-admin' {
    $dotEnv = Get-DotEnv
    $id = Read-Value $dotEnv 'HAIVE_INSTALL_ID'
    if (-not $id) { $id = 'haive' }
    $network = Read-Value $dotEnv 'HAIVE_NETWORK'
    if (-not $network) { $network = "$id-network" }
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
    $dargs += @(
      '--network', "$($e['HAIVE_INSTALL_ID'])-network",
      '-v','/var/run/docker.sock:/var/run/docker.sock',
      '-v', "$($e['HAIVE_INSTALL_DIR_HOST']):/install",
      '-e', "COMPOSE_PROJECT_NAME=$($e['COMPOSE_PROJECT_NAME'])",
      '-e', "HAIVE_INSTALL_ID=$($e['HAIVE_INSTALL_ID'])",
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
  default { Write-Host $usage }
}
