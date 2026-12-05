param(
    [string]$SourceDir = (Join-Path $PSScriptRoot "..\extension"),
    [string]$OutFile = (Join-Path $PSScriptRoot "..\dist\ai-proofreader.xpi")
)

$ErrorActionPreference = "Stop"

$resolvedSource = (Resolve-Path $SourceDir).Path
$outDir = Split-Path -Parent $OutFile
if (-not (Test-Path $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}
if (Test-Path $OutFile) {
    Remove-Item -Path $OutFile -Force
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$zip = [System.IO.Compression.ZipFile]::Open($OutFile, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    $files = Get-ChildItem -Path $resolvedSource -Recurse -File
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($resolvedSource.Length).TrimStart('\', '/')
        # Thunderbird/Gecko requires POSIX forward slashes inside .xpi archives
        $entryName = $relative -replace '\\', '/'
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip,
            $file.FullName,
            $entryName,
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    }
}
finally {
    $zip.Dispose()
}

Write-Host "Built XPI: $OutFile"
