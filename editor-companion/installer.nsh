; Detect only the installed editor executables. The stock prefix scan can
; count the installer, the old uninstaller, or an unrelated sibling folder.
!include "LogicLib.nsh"
!ifdef BUILD_UNINSTALLER
  !define BBTV_EDITOR_FUNCTION_PREFIX "un."
!else
  !define BBTV_EDITOR_FUNCTION_PREFIX ""
!endif

Var BBTVEditorInstallerPID
Var BBTVEditorProcessStatus
Var BBTVEditorProcessOutput

Function ${BBTV_EDITOR_FUNCTION_PREFIX}BBTVCheckEditorRunning
  InitPluginsDir
  File /oname=$PLUGINSDIR\bbtv-editor-processes.ps1 "${__FILEDIR__}\installer-processes.ps1"
  System::Call 'kernel32::GetCurrentProcessId() i .s'
  Pop $BBTVEditorInstallerPID
  bbtv_check_editor:
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\bbtv-editor-processes.ps1" -InstallRoot "$INSTDIR" -ExcludeProcessId $BBTVEditorInstallerPID'
    Pop $BBTVEditorProcessStatus
    Pop $BBTVEditorProcessOutput
    ${If} $BBTVEditorProcessStatus == 0
      Return
    ${ElseIf} $BBTVEditorProcessStatus == 10
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请先保存并关闭 BBTV剪辑台，再单击重试。" /SD IDCANCEL IDRETRY bbtv_check_editor
    ${Else}
      DetailPrint "$BBTVEditorProcessOutput"
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "暂时无法检查 BBTV剪辑台是否已关闭。请单击重试。" /SD IDCANCEL IDRETRY bbtv_check_editor
    ${EndIf}
    Quit
FunctionEnd

!macro customCheckAppRunning
  Call ${BBTV_EDITOR_FUNCTION_PREFIX}BBTVCheckEditorRunning
!macroend

!ifndef BUILD_UNINSTALLER
  !macro customHeader
    ShowInstDetails show
  !macroend
  !macro customInstall
    Push $0
    FileOpen $0 "$INSTDIR\bbtv-install-source.ini" w
    FileWriteUTF16LE /BOM $0 "[Installation]$\r$\nVersion=${VERSION}$\r$\nInstallerPath=$EXEPATH$\r$\n"
    FileClose $0
    Pop $0
    StrCpy $launchLink "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  !macroend
!endif
