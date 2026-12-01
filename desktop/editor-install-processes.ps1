param(
  [Parameter(Mandatory=$true)][ValidateSet('Inspect','Close','StopBackground','Canvas')][string]$Action,
  [Parameter(Mandatory=$true)][string]$RequestFile,
  [string]$ProcessFixture
)
$ErrorActionPreference='Stop'
$request=Get-Content -LiteralPath $RequestFile -Raw -Encoding UTF8 | ConvertFrom-Json
$all=if($ProcessFixture){Get-Content -LiteralPath $ProcessFixture -Raw -Encoding UTF8|ConvertFrom-Json}else{Get-CimInstance Win32_Process}
$all=@($all)
$executables=@($request.executables|ForEach-Object{[IO.Path]::GetFullPath($_)})
$roots=@($all|Where-Object{$_.ExecutablePath -and ($executables -contains ([IO.Path]::GetFullPath([string]$_.ExecutablePath)))})
foreach($tracked in @($request.trackedProcesses)){
  $existing=$all|Where-Object{$_.ProcessId -eq $tracked.pid -and $_.ExecutablePath -eq $tracked.executable -and $(if($_.CreationDate -is [datetime]){$_.CreationDate.ToUniversalTime().ToString('o')}else{[string]$_.CreationDate}) -eq $tracked.startedAt}
  if($existing -and $existing.ProcessId -notin @($roots|ForEach-Object{$_.ProcessId})){$roots+= $existing}
}
if($Action -eq 'Canvas'){$roots=@($all|Where-Object{$_.ProcessId -eq $request.canvasPid -and $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath) -eq [IO.Path]::GetFullPath($request.canvasExecutable)})}
$owned=@($roots)
$backgroundNames=@('BBTV.exe','BBTV-Editor.exe','BBTV剪辑.exe','electron.exe','python.exe','pythonw.exe','ollama.exe','ffmpeg.exe','ffprobe.exe','powershell.exe','pwsh.exe','node.exe')
do{
  $ids=@($owned|ForEach-Object{$_.ProcessId})
  $added=@($all|Where-Object{
    if($_.ParentProcessId -notin $ids -or $_.ProcessId -in $ids -or $_.Name -notin $backgroundNames){return $false}
    $candidate=$_
    $parent=$owned|Where-Object{$_.ProcessId -eq $candidate.ParentProcessId}|Select-Object -First 1
    try{return $parent -and ([datetime]$candidate.CreationDate) -ge ([datetime]$parent.CreationDate)}catch{return $false}
  })
  $owned+= $added
}while($added.Count)
$windows=@{}
if(!$ProcessFixture){
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class BBTVInstallWindows {
 public delegate bool EnumProc(IntPtr h, IntPtr p);
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p,IntPtr a);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out Rect r);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);
 public struct Rect { public int L,T,R,B; }
}
'@
  $ownedIds=@($owned|ForEach-Object{$_.ProcessId})
  $callback=[BBTVInstallWindows+EnumProc]{param($handle,$data)
    [uint32]$windowPid=0;[void][BBTVInstallWindows]::GetWindowThreadProcessId($handle,[ref]$windowPid)
    $rect=New-Object BBTVInstallWindows+Rect
    if($windowPid -in $ownedIds -and [BBTVInstallWindows]::IsWindowVisible($handle) -and [BBTVInstallWindows]::GetClientRect($handle,[ref]$rect) -and $rect.R -gt $rect.L -and $rect.B -gt $rect.T){
      if(!$windows.ContainsKey([int]$windowPid)){$windows[[int]$windowPid]=@()};$windows[[int]$windowPid]+=$handle
    };return $true
  };[void][BBTVInstallWindows]::EnumWindows($callback,[IntPtr]::Zero)
}
$rows=@($owned|ForEach-Object{
  $start=if($_.CreationDate -is [datetime]){$_.CreationDate.ToUniversalTime().ToString('o')}else{[string]$_.CreationDate}
  $visible=if($ProcessFixture){[bool]$_.Visible}else{$windows.ContainsKey([int]$_.ProcessId)}
  @{pid=[int]$_.ProcessId;parentPid=[int]$_.ParentProcessId;name=$_.Name;executable=$_.ExecutablePath;startedAt=$start;visible=$visible;project=([string]$_.CommandLine -match '(?:^|\s)--project(?:\s|$)');commandLine=$_.CommandLine}
})
if($Action -eq 'Close'){
  foreach($row in $rows|Where-Object{$_.visible}){
    if(!$ProcessFixture){foreach($handle in $windows[$row.pid]){[void][BBTVInstallWindows]::PostMessage($handle,0x10,[IntPtr]::Zero,[IntPtr]::Zero)}}
  }
}
if($Action -eq 'StopBackground'){
  if(@($rows|Where-Object{$_.visible -or $_.project}).Count){throw 'Editing windows or project processes are still open; installation was not started.'}
  foreach($row in ($rows|Sort-Object -Property pid -Descending)){
    if(!$ProcessFixture){
      $current=Get-CimInstance Win32_Process -Filter "ProcessId=$($row.pid)" -ErrorAction SilentlyContinue
      if($current -and $current.ExecutablePath -eq $row.executable -and $current.CreationDate.ToUniversalTime().ToString('o') -eq $row.startedAt){Stop-Process -Id $row.pid -Force -ErrorAction SilentlyContinue}
    }
  }
}
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress
