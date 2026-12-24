param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$old = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($old -split ';' | Where-Object { $_ -and $_ -ne $dir })
if (!$Remove) {
  # Prefer this release over earlier headless and legacy launcher directories.
  $parts = @($dir) + $parts
}
$new = $parts -join ';'
if ($old -ne $new) { [Environment]::SetEnvironmentVariable('Path', $new, 'User') }
