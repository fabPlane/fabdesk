# Post-build Authenticode check for fabPlane Windows NSIS installers.
# Used by .github/workflows/release.yml after electron-builder on windows-latest.
#
# Prints signer subject, thumbprint, timestamp, and Status for each .exe.
# Fails when signing credentials are configured (or REQUIRE_WIN_SIGNING is set)
# and Status is not Valid. Warns clearly when the artifact is unsigned.
#
# Secrets / env: see scripts/windows-signing.cjs and docs/releases.md.
param(
  [Parameter(Mandatory = $true)]
  [string] $InstallerDir,
  [string] $Pattern = "*.exe"
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false
$helper = Join-Path $PSScriptRoot "windows-signing.cjs"
if (-not (Test-Path $helper)) { throw "missing $helper" }
if (-not (Get-Command bun -ErrorAction SilentlyContinue)) { throw "bun is required to resolve Windows signing mode" }

$stateJson = & bun $helper --json
if ($LASTEXITCODE -ne 0) {
  Write-Host "::error::$stateJson"
  exit $LASTEXITCODE
}
$state = $stateJson | ConvertFrom-Json
Write-Host "Windows signing mode: $($state.mode)"
if ($state.warning) { Write-Host $state.warning }

if (-not (Test-Path $InstallerDir)) { throw "installer dir not found: $InstallerDir" }
$exes = @(Get-ChildItem -Path $InstallerDir -Filter $Pattern -File | Where-Object { $_.Name -notmatch 'uninstaller' } | Sort-Object Name)
if ($exes.Count -eq 0) {
  Write-Host "::error::No Windows .exe installer found in $InstallerDir"
  exit 1
}

function Get-SignatureTimestamp([System.Management.Automation.Signature] $Signature, [string] $Path) {
  $signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if (-not $signtool) {
    $sdk = Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin" -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
      Where-Object { $_.DirectoryName -match '\\x64$' } |
      Sort-Object FullName -Descending |
      Select-Object -First 1
    if ($sdk) { $signtool = $sdk.FullName }
  }
  if ($signtool) {
    $verify = & $signtool verify /pa /v $Path 2>&1 | Out-String
    foreach ($line in ($verify -split "`r?`n")) {
      if ($line -match 'Signing Time:\s*(.+)\s*$') { return $Matches[1].Trim() }
    }
  }
  if ($Signature.TimeStamperCertificate) {
    return "timestamped (TSA $($Signature.TimeStamperCertificate.Subject))"
  }
  return "(none)"
}

$failed = $false
foreach ($exe in $exes) {
  $sig = Get-AuthenticodeSignature -FilePath $exe.FullName
  $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { "(none)" }
  $thumbprint = if ($sig.SignerCertificate) { $sig.SignerCertificate.Thumbprint } else { "(none)" }
  $timestamp = Get-SignatureTimestamp $sig $exe.FullName
  Write-Host ""
  Write-Host "Authenticode: $($exe.Name)"
  Write-Host "  Status:      $($sig.Status)"
  Write-Host "  Subject:     $subject"
  Write-Host "  Thumbprint:  $thumbprint"
  Write-Host "  Timestamp:   $timestamp"
  if ($sig.StatusMessage) { Write-Host "  Message:     $($sig.StatusMessage)" }

  $evalJson = & bun $helper --evaluate --status "$($sig.Status)"
  $eval = $evalJson | ConvertFrom-Json
  if ($eval.unsignedWarning) {
    Write-Host "::warning::$($exe.Name): $($eval.message)"
  } elseif (-not $eval.ok) {
    Write-Host "::error::$($exe.Name): $($eval.message)"
    $failed = $true
  } else {
    Write-Host $eval.message
  }
  if ($LASTEXITCODE -ne 0) { $failed = $true }
}

if ($failed) { exit 1 }
Write-Host ""
Write-Host "Windows Authenticode check passed ($($exes.Count) installer(s), mode=$($state.mode))."
