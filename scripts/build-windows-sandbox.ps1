param(
    [Parameter(Mandatory = $true)]
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$launcherSource = Join-Path $PSScriptRoot '..\src\adapters\windows\AppContainerLauncher.cs'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw 'The Windows .NET Framework x64 C# compiler is unavailable.'
}

$destination = [System.IO.Path]::GetFullPath($OutputDirectory)
if (-not (Test-Path -LiteralPath $destination -PathType Container)) {
    New-Item -Path $destination -ItemType Directory | Out-Null
}
$launcher = Join-Path $destination 'doself-appcontainer.exe'
if (Test-Path -LiteralPath $launcher) {
    throw "Launcher already exists at $launcher. Use a fresh output directory."
}

& $compiler /nologo /target:exe /platform:x64 /optimize+ "/out:$launcher" $launcherSource
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Get-Item -LiteralPath $launcher
