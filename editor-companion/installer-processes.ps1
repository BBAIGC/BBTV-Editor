param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [int]$ExcludeProcessId = 0,
  [string]$ProcessFixture
)
$ErrorActionPreference = 'Stop'
try {
  $root = [IO.Path]::GetFullPath($InstallRoot)
  if (-not [IO.Path]::IsPathRooted($InstallRoot)) { throw 'Installation directory must be absolute.' }
  $executables = @(
    [IO.Path]::Combine($root, 'BBTV-Editor.exe'),
    [IO.Path]::Combine($root, 'resources', 'editor-native', 'BBTV-Editor.exe')
  )
  # Exact executable paths avoid matching Setup, the uninstaller, and sibling
  # directories whose names merely start with the installation directory.
  $processes = if ($ProcessFixture) {
    Get-Content -LiteralPath $ProcessFixture -Raw | ConvertFrom-Json
  } else {
    Get-CimInstance -ClassName Win32_Process -Filter "Name = 'BBTV-Editor.exe'"
  }
  $running = @($processes | Where-Object {
    $_.ProcessId -ne $ExcludeProcessId -and $_.ExecutablePath -and
    ($executables -contains [IO.Path]::GetFullPath($_.ExecutablePath))
  })
  if ($running.Count) { exit 10 }
  exit 0
} catch {
  Write-Output $_.Exception.Message
  exit 20
}
