param([Parameter(Mandatory=$true)][string]$RequestFile)
$ErrorActionPreference='Stop'
$request=Get-Content -LiteralPath $RequestFile -Raw -Encoding UTF8|ConvertFrom-Json
$status=Join-Path ([IO.Path]::GetDirectoryName($RequestFile)) 'launcher-status.json'
function Report($state,$message=''){@{state=$state;message=$message;at=[DateTime]::UtcNow.ToString('o')}|ConvertTo-Json|Set-Content -LiteralPath $status -Encoding utf8}
function SameProcess($record){
 $current=Get-CimInstance Win32_Process -Filter "ProcessId=$($record.pid)" -ErrorAction SilentlyContinue
 return $current -and $current.ExecutablePath -eq $record.executable -and $current.CreationDate.ToUniversalTime().ToString('o') -eq $record.startedAt
}
try{
 if($request.schema -ne 1 -or !$request.installer.filename -or ![IO.Path]::IsPathRooted($request.installer.filename) -or $request.installer.sha256 -notmatch '^[a-f0-9]{64}$' -or @($request.canvasProcesses).Count -lt 1){throw 'Invalid installer handoff.'}
 Report 'waiting'
 $deadline=[DateTime]::UtcNow.AddSeconds(120)
 do{
  if(Test-Path -LiteralPath (Join-Path ([IO.Path]::GetDirectoryName($RequestFile)) 'cancel.json')){Report 'canceled';exit 0}
  $remaining=@($request.canvasProcesses+$request.editorProcesses|Where-Object{SameProcess $_})
  if(!$remaining.Count){break}
  if([DateTime]::UtcNow -ge $deadline){throw 'BBTV processes have not fully exited; installer was not opened.'}
  Start-Sleep -Milliseconds 250
 }while($true)
 $file=Get-Item -LiteralPath $request.installer.filename
 if(Test-Path -LiteralPath (Join-Path ([IO.Path]::GetDirectoryName($RequestFile)) 'cancel.json')){Report 'canceled';exit 0}
 $stream=[IO.File]::OpenRead($file.FullName);$algorithm=[Security.Cryptography.SHA256]::Create()
 try{$digest=[BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','').ToLowerInvariant()}finally{$stream.Dispose();$algorithm.Dispose()}
 if($file.Length -ne $request.installer.bytes -or $digest -ne $request.installer.sha256){throw 'Installer verification failed after shutdown.'}
 Report 'launching'
 $child=Start-Process -FilePath $file.FullName -WorkingDirectory $file.DirectoryName -WindowStyle Normal -PassThru
 Report 'launched' "Installer PID $($child.Id)"
}catch{Report 'error' $_.Exception.Message;exit 1}
