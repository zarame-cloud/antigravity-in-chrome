<#
  Antigravity in Chrome - installer (Windows, current user only; no administrator rights needed)

  What it does:
    1. Checks Node.js (18 or later)
    2. Installs runtime dependencies (npm ci --omit=dev)
    3. Registers the Native Messaging host for Chrome, Edge, Brave and Chromium (HKCU)
    4. Adds the "agy-chrome" MCP server to Antigravity's mcp_config.json (skip with -NoMcpConfig)
    5. Installs the Antigravity plugin with the browser routing rules (skip with -NoPlugin)

  Loading the extension is a manual step; see README.md.
#>
[CmdletBinding()]
param(
    [switch]$NoMcpConfig,
    [switch]$NoPlugin,
    [string]$McpServerName = 'agy-chrome'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$hostName = 'com.antigravity.agy_in_chrome'
$extensionId = 'dmlhbplkkneckipikcpapodkjjokhjbo'
$browserKeys = @(
    'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
    'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
    'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
    'HKCU:\Software\Chromium\NativeMessagingHosts'
)

function Write-Step([string]$text) { Write-Host "==> $text" -ForegroundColor Cyan }

# Files extracted from a downloaded zip carry the "downloaded from the internet" mark.
Get-ChildItem -LiteralPath $root -Recurse -File -ErrorAction SilentlyContinue |
    Unblock-File -ErrorAction SilentlyContinue

Write-Step 'Checking Node.js'
$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) {
    throw 'Node.js was not found. Install Node.js 18 or later (LTS recommended) from https://nodejs.org/ and run this script again in a new terminal.'
}
$node = $nodeCmd.Source
$nodeVersion = (& $node -p 'process.versions.node').Trim()
if ([int]($nodeVersion.Split('.')[0]) -lt 18) {
    throw "Node.js $nodeVersion is too old. Install Node.js 18 or later."
}
Write-Host "    $node (v$nodeVersion)"

Write-Step 'Installing dependencies (npm ci --omit=dev)'
$npmCmd = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $npmCmd) { throw 'npm was not found. It is installed together with Node.js.' }
Push-Location -LiteralPath $root
try {
    & $npmCmd.Source ci --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit code $LASTEXITCODE)." }
} finally {
    Pop-Location
}

Write-Step 'Registering the Native Messaging host'
$installDir = Join-Path $root 'install'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null

# cmd.exe reads .bat files in the OEM code page; %~dp0 keeps non-ASCII folder names safe.
$launcherPath = Join-Path $installDir 'host-launcher.bat'
$oem = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
$launcherText = "@echo off`r`n`"$node`" `"%~dp0..\native-host\host.mjs`"`r`n"
[System.IO.File]::WriteAllText($launcherPath, $launcherText, $oem)

# A relative "path" is resolved from the manifest's folder on Windows.
$manifestPath = Join-Path $installDir "$hostName.json"
$manifest = [ordered]@{
    name            = $hostName
    description     = 'Antigravity in Chrome Native Messaging host'
    path            = 'host-launcher.bat'
    type            = 'stdio'
    allowed_origins = @("chrome-extension://$extensionId/")
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($manifestPath, (($manifest | ConvertTo-Json -Depth 4) + "`r`n"), $utf8NoBom)

foreach ($base in $browserKeys) {
    $key = "$base\$hostName"
    if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
    Set-ItemProperty -LiteralPath $key -Name '(Default)' -Value $manifestPath
    Write-Host "    $key"
}

if ($NoMcpConfig) {
    Write-Step 'Skipped mcp_config.json (-NoMcpConfig)'
} else {
    Write-Step "Adding the '$McpServerName' MCP server to Antigravity"
    & $node (Join-Path $root 'scripts\configure-mcp.mjs') add --name $McpServerName --node $node --server (Join-Path $root 'mcp-server\server.mjs')
    if ($LASTEXITCODE -ne 0) { throw "Could not update mcp_config.json (exit code $LASTEXITCODE)." }
}

# Antigravity loads rules from plugins under the global customization root (~/.gemini/config/plugins/<name>).
if ($NoPlugin) {
    Write-Step 'Skipped the Antigravity plugin (-NoPlugin)'
} else {
    Write-Step 'Installing the Antigravity plugin (browser routing rules)'
    $pluginSource = Join-Path $root 'antigravity-plugin\antigravity-in-chrome'
    $pluginTarget = Join-Path $env:USERPROFILE '.gemini\config\plugins\antigravity-in-chrome'
    if (Test-Path -LiteralPath $pluginTarget) { Remove-Item -LiteralPath $pluginTarget -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $pluginTarget) | Out-Null
    Copy-Item -LiteralPath $pluginSource -Destination $pluginTarget -Recurse
    Write-Host "    $pluginTarget"
}

$extensionDir = Join-Path $root 'extension'
Write-Host ''
Write-Host 'Done. Two manual steps remain:' -ForegroundColor Green
Write-Host '  1. Load the extension: open chrome://extensions (edge://extensions, brave://extensions),'
Write-Host '     turn on Developer mode, choose "Load unpacked" and select this folder:'
Write-Host "       $extensionDir"
Write-Host '  2. Restart Antigravity so it loads the MCP server and the plugin.'
