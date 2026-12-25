; Included by electron-builder.yml. The daemon outlives the app and runs from the install directory, where
; electron-builder's own check ends every process, and with it the running tasks. customCheckAppRunning replaces that
; check in the installer and in the uninstaller, so the daemon is looked for first and the original check runs after it.

; electron-builder leaves these out when customCheckAppRunning is defined.
!include "getProcessInfo.nsh"
Var pid

; Returns only when no daemon runs from DIR.
!macro waitForDaemon DIR
  !define DAEMON_CHECK_ID ${__COUNTER__}
  checkDaemon${DAEMON_CHECK_ID}:
  ${if} ${FileExists} "${DIR}\resources\sidecar\node.exe"
    ClearErrors
    ; Windows refuses write access to a running program. Nothing is written.
    FileOpen $0 "${DIR}\resources\sidecar\node.exe" a
    ${if} ${errors}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "The ${PRODUCT_NAME} background service is still running and may have active tasks.$\r$\n$\r$\nOpen ${PRODUCT_NAME}, go to Settings, choose Stop background service and quit, then click Retry. Cancel leaves everything as it is." /SD IDCANCEL IDRETRY checkDaemon${DAEMON_CHECK_ID}
      SetErrorLevel 2
      Quit
    ${endif}
    FileClose $0
  ${endif}
  ClearErrors
  !undef DAEMON_CHECK_ID
!macroend

!macro customCheckAppRunning
  Push $0
  !insertmacro waitForDaemon "$INSTDIR"
  !ifndef BUILD_UNINSTALLER
    ; With /D the new version goes elsewhere, but the installed one is removed all the same.
    ${if} $perUserInstallationFolder != ""
      !insertmacro waitForDaemon "$perUserInstallationFolder"
    ${endif}
  !endif
  Pop $0
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

; electron-builder deletes the folders named after the product. The data keeps the first name (src/main/user-data.ts).
!macro customUnInstall
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${ifNot} ${Errors}
    ; Not RMDir /r: task folders there hold junctions into the user's repositories (bootstrap.link), and it may
    ; follow them. rmdir of cmd removes a junction without entering it.
    ; cmd reads the path from %APPDATA% itself: a path written into the command would have its own %...% replaced.
    nsExec::Exec '"$SYSDIR\cmd.exe" /c rmdir /s /q "%APPDATA%\gnsh-orchestrator"'
    Pop $R1
  ${endif}
  ClearErrors
!macroend
