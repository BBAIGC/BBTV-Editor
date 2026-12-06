param(
 [Parameter(Mandatory=$true)][string]$RequestFile,
 [Parameter(Mandatory=$true)][string]$LauncherScript
)
$ErrorActionPreference='Stop'
if(![IO.Path]::IsPathRooted($RequestFile) -or ![IO.Path]::IsPathRooted($LauncherScript)){throw 'Installer helper paths must be absolute.'}
$directory=[IO.Path]::GetDirectoryName($RequestFile)
$arguments=@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"'+$LauncherScript+'"'),'-RequestFile',('"'+$RequestFile+'"'))
# Start-Process gives Windows PowerShell its own hidden console. Node's
# DETACHED_PROCESS flag can make the legacy host exit before running -File.
$child=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $directory 'launcher-stdout.log') -RedirectStandardError (Join-Path $directory 'launcher-stderr.log')
@{pid=[int]$child.Id}|ConvertTo-Json -Compress
