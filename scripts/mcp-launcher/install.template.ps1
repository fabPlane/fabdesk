# fabPlane MCP one-line installer for Windows x64.
# Verifies SHA-256 against pinned release metadata, installs into
# %USERPROFILE%\.local\share\fabplane\mcp\<version>, and adds
# %LOCALAPPDATA%\fabplane\bin\fabplane-mcp.cmd to User PATH.
$ErrorActionPreference = 'Stop'

$ReleaseVersion = '@RELEASE_VERSION@'
$AssetVersion = '@WIN_VERSION@'
$AssetUrl = '@WIN_URL@'
$AssetBytesRaw = '@WIN_BYTES@'
$AssetSha256 = '@WIN_SHA256@'

function Fail([string]$Message) {
  throw "fabPlane MCP: $Message"
}

# 1. Fail fast: check architecture and release metadata
$Arch = $env:PROCESSOR_ARCHITECTURE
$Arch64 = $env:PROCESSOR_ARCHITEW6432
if (-not [Environment]::Is64BitOperatingSystem -or ($Arch -ne 'AMD64' -and $Arch64 -ne 'AMD64')) {
  Fail "unsupported Windows architecture ($Arch). Only Windows x64 is supported."
}

if ([string]::IsNullOrWhiteSpace($AssetVersion) -or
    [string]::IsNullOrWhiteSpace($AssetUrl) -or
    [string]::IsNullOrWhiteSpace($AssetBytesRaw) -or
    [string]::IsNullOrWhiteSpace($AssetSha256)) {
  Fail "release $ReleaseVersion does not include a kit for windows-x64."
}
$AssetBytes = [int64]$AssetBytesRaw

# 2. Fail fast: require Node.js >= 22
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Fail 'Node.js 22+ is required. Install it first: winget install OpenJS.NodeJS.LTS (or https://nodejs.org)'
}
$NodeVersion = [string]((& $NodeCmd.Source -p 'process.versions.node' 2>$null) | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($NodeVersion)) {
  Fail 'unable to determine Node.js version. Install Node.js 22+: winget install OpenJS.NodeJS.LTS (or https://nodejs.org)'
}
$NodeMajor = 0
if (-not [int]::TryParse(($NodeVersion.Trim().Split('.')[0]), [ref]$NodeMajor) -or $NodeMajor -lt 22) {
  Fail "Node.js 22+ is required (found v$($NodeVersion.Trim())). Upgrade with: winget install OpenJS.NodeJS.LTS (or https://nodejs.org)"
}

# 3. Require Windows System32 tar.exe (never Git Bash tar)
$TarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path -LiteralPath $TarExe)) {
  Fail "Windows system tar was not found at $TarExe."
}

$CacheDir = Join-Path $env:USERPROFILE '.local\share\fabplane\mcp'
$RootDir = Join-Path $CacheDir $AssetVersion
$ReceiptPath = Join-Path $RootDir '.archive-sha256'

function Verify-Install {
  if (-not (Test-Path -LiteralPath $ReceiptPath)) {
    Fail "missing checksum receipt at $ReceiptPath"
  }
  $InstalledSha = [System.IO.File]::ReadAllText($ReceiptPath)
  if ($InstalledSha -ne $AssetSha256) {
    Fail "different archive already installed at $RootDir"
  }
  foreach ($rel in @('launch.mjs', 'runtime.sha256', 'fabdesk-core.exe', 'engines\versions.json')) {
    $full = Join-Path $RootDir $rel
    if (-not (Test-Path -LiteralPath $full)) {
      Fail "incomplete installation: missing $full"
    }
  }
}

# 4. Download, verify SHA-256, and atomically stage if not already installed
if (-not (Test-Path -LiteralPath $RootDir)) {
  if ([Environment]::GetEnvironmentVariable('FABDESK_OFFLINE') -eq '1') {
    Fail "offline and missing $RootDir. Run the installer online first."
  }

  New-Item -ItemType Directory -Path $CacheDir -Force | Out-Null

  # Check free disk space (~2 GiB + archive size)
  $DriveRoot = [System.IO.Path]::GetPathRoot($CacheDir)
  $DriveInfo = [System.IO.DriveInfo]::new($DriveRoot)
  $RequiredBytes = $AssetBytes + [int64]2147483648
  if ($DriveInfo.AvailableFreeSpace -lt $RequiredBytes) {
    $NeedMiB = [math]::Ceiling($RequiredBytes / 1048576)
    $HaveMiB = [math]::Floor($DriveInfo.AvailableFreeSpace / 1048576)
    Fail "insufficient free disk space on $DriveRoot (need ~${NeedMiB} MiB, have ${HaveMiB} MiB)."
  }

  Write-Host "Installing fabPlane MCP $AssetVersion (windows-x64) into $RootDir"
  $StageDir = "$RootDir." + [System.Guid]::NewGuid().ToString('N').Substring(0, 8)
  New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

  try {
    $ArchivePath = Join-Path $StageDir 'download.tgz'
    $CurlExe = Join-Path $env:SystemRoot 'System32\curl.exe'
    if (Test-Path -LiteralPath $CurlExe) {
      & $CurlExe -fL --progress-bar $AssetUrl -o $ArchivePath
      if ($LASTEXITCODE -ne 0) {
        Fail "download failed from $AssetUrl (curl exit code $LASTEXITCODE)."
      }
    } else {
      $PrevProgress = $ProgressPreference
      # Windows PowerShell 5.1 Invoke-WebRequest is 10-50x slower with progress enabled.
      $ProgressPreference = if ($PSVersionTable.PSVersion.Major -ge 7) { 'Continue' } else { 'SilentlyContinue' }
      try {
        try {
          [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        } catch {}
        Invoke-WebRequest -Uri $AssetUrl -OutFile $ArchivePath -UseBasicParsing
      } finally {
        $ProgressPreference = $PrevProgress
      }
    }

    # Windows PowerShell 5.1 can inherit a PSModulePath without Get-FileHash.
    # Stream the kit using APIs shared by .NET Framework and modern .NET.
    $Sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
      $ArchiveStream = [System.IO.File]::OpenRead($ArchivePath)
      try {
        $ActualSha = [BitConverter]::ToString($Sha256.ComputeHash($ArchiveStream)).Replace('-', '').ToLowerInvariant()
      } finally {
        $ArchiveStream.Dispose()
      }
    } finally {
      $Sha256.Dispose()
    }
    if ($ActualSha -ne $AssetSha256.ToLowerInvariant()) {
      Fail "archive SHA-256 mismatch (expected $AssetSha256, got $ActualSha)."
    }

    $ActualBytes = (Get-Item -LiteralPath $ArchivePath).Length
    if ($ActualBytes -ne $AssetBytes) {
      Fail "archive size mismatch (expected $AssetBytes bytes, got $ActualBytes bytes)."
    }

    & $TarExe -xzf $ArchivePath --strip-components=1 -C $StageDir
    if ($LASTEXITCODE -ne 0) {
      Fail "tar extraction failed with exit code $LASTEXITCODE."
    }
    Remove-Item -LiteralPath $ArchivePath -Force

    # Write receipt without BOM or trailing newline to match bootstrap.mjs and setup.cjs
    [System.IO.File]::WriteAllText(
      (Join-Path $StageDir '.archive-sha256'),
      $AssetSha256,
      [System.Text.UTF8Encoding]::new($false)
    )

    try {
      [System.IO.Directory]::Move($StageDir, $RootDir)
    } catch {
      if (-not (Test-Path -LiteralPath $RootDir)) {
        throw
      }
    }
  } finally {
    if (Test-Path -LiteralPath $StageDir) {
      Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

Verify-Install

# 5. Install fabplane-mcp.cmd shim in %LOCALAPPDATA%\fabplane\bin and update PATH
$BinDir = Join-Path $env:LOCALAPPDATA 'fabplane\bin'
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
$ShimPath = Join-Path $BinDir 'fabplane-mcp.cmd'
$ShimContent = "@echo off`r`nnode `"%USERPROFILE%\.local\share\fabplane\mcp\$AssetVersion\launch.mjs`" %*`r`n"
[System.IO.File]::WriteAllText($ShimPath, $ShimContent, [System.Text.UTF8Encoding]::new($false))

$NormalizedBin = $BinDir.TrimEnd('\')
$UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$UserEntries = if ($UserPath) { $UserPath -split ';' | Where-Object { $_ -ne '' } } else { @() }
$InUserPath = $false
foreach ($entry in $UserEntries) {
  if ($entry.TrimEnd('\') -ieq $NormalizedBin) {
    $InUserPath = $true
    break
  }
}
if (-not $InUserPath -and $env:FABPLANE_MCP_SESSION_ONLY -ne '1') {
  $NewUserPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
}

$SessionEntries = if ($env:Path) { $env:Path -split ';' | Where-Object { $_ -ne '' } } else { @() }
$InSessionPath = $false
foreach ($entry in $SessionEntries) {
  if ($entry.TrimEnd('\') -ieq $NormalizedBin) {
    $InSessionPath = $true
    break
  }
}
if (-not $InSessionPath) {
  $env:Path = if ($env:Path) { "$env:Path;$BinDir" } else { $BinDir }
}

# 6. Post-install check
if ([Environment]::GetEnvironmentVariable('FABPLANE_MCP_SKIP_DOCTOR') -ne '1') {
  & $ShimPath doctor
  if ($LASTEXITCODE -ne 0) {
    Fail 'doctor check failed. Fix the reported issue and re-run fabplane-mcp doctor.'
  }
}

# 7. Next-step banner
Write-Host ''
Write-Host "fabPlane MCP $AssetVersion installed."
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  1. fabplane-mcp init .\my-board'
Write-Host '  2. cd .\my-board; claude   # or: codex'
Write-Host '  3. Ask your agent to run fabplane_status'
