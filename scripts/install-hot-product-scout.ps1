$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'run-hot-product-scout.ps1'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
    throw 'Run the setup script from the scripts folder in your local portal checkout.'
}
if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
    throw 'Install Codex CLI and make sure codex is on PATH before running setup.'
}

$protocol = 'HKCU:\Software\Classes\kapruka-scout'
$command = "$protocol\shell\open\command"
New-Item -Path $protocol -Force | Out-Null
Set-Item -Path $protocol -Value 'URL:Kapruka Product Scout'
New-ItemProperty -Path $protocol -Name 'URL Protocol' -Value '' -Force | Out-Null
New-Item -Path $command -Force | Out-Null
# The browser URL is deliberately omitted. Only the fixed launcher is run.
Set-Item -Path $command -Value ('"{0}" -NoProfile -NoExit -File "{1}"' -f (Get-Process -Id $PID).Path, $launcher)
Write-Host 'Installed. Open Hot Products and select Scout with Codex.'
