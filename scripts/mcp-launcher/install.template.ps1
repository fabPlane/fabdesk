# Both modes consume the same Windows x64 NSIS installer.
$ErrorActionPreference = 'Stop'
$work = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -Type Directory -Path $work | Out-Null
try {
  $source = '@win_url@'
  if ($source.StartsWith('https://')) {
    $exe = Join-Path $work 'fabplane.exe'
    Invoke-WebRequest -UseBasicParsing -Uri $source -OutFile $exe
  } else {
    $exe = Join-Path $PSScriptRoot $source
  }
  if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne '@win_sha@') { throw 'Desktop download checksum mismatch.' }
  $options = @{ FilePath = $exe; Wait = $true; PassThru = $true }
  if ($env:FABPLANE_NO_DESKTOP_APP -eq '1') {
    $options.ArgumentList = @('/S', '/currentuser')
  }
  $result = Start-Process @options
  if ($result.ExitCode -ne 0) { throw "Installer exited with $($result.ExitCode)" }
  Write-Host 'Open a new terminal and run fabplane-mcp doctor.'
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force
}
