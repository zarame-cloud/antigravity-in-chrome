<#
  Antigravity in Chrome - uninstaller (current user)

  Removes the Native Messaging registration, the "agy-chrome" entry in Antigravity's
  mcp_config.json and the Antigravity plugin, but only when they belong to this copy
  (use -Force to remove anyway).
  Remove the extension itself from chrome://extensions afterwards.
#>
[CmdletBinding()]
param(
    [switch]$NoMcpConfig,
    [string]$McpServerName = 'agy-chrome',
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$hostName = 'com.antigravity.agy_in_chrome'
$installDir = Join-Path $root 'install'
$manifestPath = Join-Path $installDir "$hostName.json"
$browserKeys = @(
    'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
    'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
    'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
    'HKCU:\Software\Chromium\NativeMessagingHosts'
)

foreach ($base in $browserKeys) {
    $key = "$base\$hostName"
    if (-not (Test-Path -LiteralPath $key)) { continue }
    $value = (Get-Item -LiteralPath $key).GetValue('')
    if ($Force -or $value -eq $manifestPath) {
        Remove-Item -LiteralPath $key -Recurse -Force
        Write-Host "Removed $key"
    } else {
        Write-Host "Kept $key (it points to another copy: $value). Use -Force to remove it."
    }
}

foreach ($file in @($manifestPath, (Join-Path $installDir 'host-launcher.bat'))) {
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
}

$pluginTarget = Join-Path $env:USERPROFILE '.gemini\config\plugins\antigravity-in-chrome'
$pluginManifest = Join-Path $pluginTarget 'plugin.json'
if (Test-Path -LiteralPath $pluginManifest) {
    $isOurs = (Get-Content -LiteralPath $pluginManifest -Raw) -match 'zarame-cloud/antigravity-in-chrome'
    if ($Force -or $isOurs) {
        Remove-Item -LiteralPath $pluginTarget -Recurse -Force
        Write-Host "Removed $pluginTarget"
    } else {
        Write-Host "Kept $pluginTarget (it is not this project's plugin). Use -Force to remove it."
    }
}

if (-not $NoMcpConfig) {
    $nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCmd) {
        $forceArg = @()
        if ($Force) { $forceArg = @('--force') }
        & $nodeCmd.Source (Join-Path $root 'scripts\configure-mcp.mjs') remove --name $McpServerName --server (Join-Path $root 'mcp-server\server.mjs') @forceArg
    } else {
        Write-Host "Node.js was not found, so mcp_config.json was not changed. Remove the '$McpServerName' entry by hand if needed."
    }
}

Write-Host ''
Write-Host 'Done. Remove "Antigravity in Chrome" from chrome://extensions (and Edge / Brave if used),'
Write-Host 'then restart Antigravity.'
