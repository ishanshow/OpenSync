# OpenSync Extension Build Script
# Generates a .zip file ready to upload to Firefox Add-ons (addons.mozilla.org)
#
# Usage:  .\build.ps1
#
# Prerequisites: PowerShell 5.1+ (ships with Windows 10/11)
#
# IMPORTANT: Before running, update the version in BOTH places:
#   1. manifest.json   -> "version": "x.y.z"
#   2. popup/popup.html -> <span class="version-badge">vx.y.z</span>

param(
    [switch]$SkipVersionCheck
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Read version from manifest.json
$manifest = Get-Content ".\manifest.json" -Raw | ConvertFrom-Json
$version = $manifest.version

if (-not $version) {
    Write-Error "Could not read version from manifest.json"
    exit 1
}

Write-Host "Building OpenSync v$version ..." -ForegroundColor Cyan

# Check that popup/popup.html version badge matches
if (-not $SkipVersionCheck) {
    $popupHtml = Get-Content ".\popup\popup.html" -Raw
    if ($popupHtml -notmatch "v$version") {
        Write-Error "Version mismatch: manifest.json says $version but popup.html does not contain 'v$version'. Update popup/popup.html to match."
        exit 1
    }
}

$zipName = "OpenSync-v$version.zip"
$zipPath = Join-Path (Get-Location).Path $zipName

# Remove old zip if it exists
if (Test-Path $zipPath) {
    Remove-Item $zipPath -Force
    Write-Host "  Removed existing $zipName"
}

# Build the zip using .NET APIs to ensure forward-slash paths (required by Firefox)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$basePath = (Get-Location).Path
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)

# Explicit allowlist. A blocklist would silently include stray local files
# (for example a .env) in the signed add-on package.
$includeItems = @(
    'manifest.json',
    'background.js',
    'content',
    'popup',
    'lib',
    'icons'
)

$files = @()
foreach ($item in $includeItems) {
    $itemPath = Join-Path $basePath $item
    if (-not (Test-Path $itemPath)) {
        Write-Error "Missing required extension file/directory: $item"
        exit 1
    }

    if ((Get-Item $itemPath).PSIsContainer) {
        $files += Get-ChildItem -Path $itemPath -Recurse -File
    } else {
        $files += Get-Item $itemPath
    }
}

$files = $files | Where-Object {
    $_.Name -ne 'icon-1024.png'
} | Sort-Object FullName

foreach ($f in $files) {
    # Convert backslashes to forward slashes (zip spec + Firefox requirement)
    $rel = $f.FullName.Substring($basePath.Length + 1).Replace('\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $rel) | Out-Null
    Write-Host "  + $rel"
}

$zip.Dispose()

$size = (Get-Item $zipPath).Length
$sizeKB = [math]::Round($size / 1024, 1)

Write-Host ""
Write-Host "Created $zipName ($sizeKB KB)" -ForegroundColor Green
Write-Host "Upload at: https://addons.mozilla.org/developers/addon/submit" -ForegroundColor DarkGray
