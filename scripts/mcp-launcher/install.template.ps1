# Both modes consume the same Windows x64 NSIS installer.
$ErrorActionPreference = 'Stop'
$work = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -Type Directory -Path $work | Out-Null
try {
  $exe = Join-Path $work 'fabplane.exe'
  Invoke-WebRequest -UseBasicParsing -Uri '@win_url@' -OutFile $exe
  if ((Get-FileHash $exe -Algorithm SHA256).Hash -ne '@win_sha@') { throw 'Desktop download checksum mismatch.' }
  if ($env:FABPLANE_NO_DESKTOP_APP -ne '1') {
    $result = Start-Process -FilePath $exe -Wait -PassThru
    if ($result.ExitCode -ne 0) { throw "Installer exited with $($result.ExitCode)" }
  } else {
    $seven = (Get-Command 7z.exe -CommandType Application -ErrorAction Stop).Source
    $dest = Join-Path $env:LOCALAPPDATA 'fabplane\builds\@tag@-headless'
    if (Test-Path -LiteralPath $dest) { throw "Build already exists at $dest" }
    $stage = Join-Path $work 'build'
    & $seven e -y "-o$work" $exe '-ir!app-64.7z' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not unpack installer' }
    $archive = Join-Path $work 'app-64.7z'
    if (!(Test-Path $archive)) { $archive = $exe }
    & $seven x -y "-o$stage" $archive 'resources/core/*' 'resources/pcb/*' 'resources/kicad/*' 'resources/cli/*' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract runtime' }
    & "$stage\resources\core\fabdesk-core.exe" mcp-cli doctor
    if ($LASTEXITCODE -ne 0) { throw 'Runtime verification failed' }
    New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
    Move-Item -LiteralPath $stage -Destination $dest
    & "$dest\resources\cli\mcp-path.ps1"
    $env:Path = "$dest\resources\cli;$env:Path"
  }
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force
}
