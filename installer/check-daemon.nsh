; Included by electron-builder.yml. The daemon outlives the app and runs from the install directory, where
; electron-builder's own check ends every process, and with it the running tasks. customInit runs in .onInit: after the
; install directory is known (registry or /D) and before that check, which is part of the install section.
!macro customInit
  Push $0
  checkDaemon:
  ${if} ${FileExists} "$INSTDIR\resources\sidecar\node.exe"
    ClearErrors
    ; Windows refuses write access to a running program. Nothing is written.
    FileOpen $0 "$INSTDIR\resources\sidecar\node.exe" a
    ${if} ${errors}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "The ${PRODUCT_NAME} daemon is still running and may have active tasks.$\r$\n$\r$\nOpen ${PRODUCT_NAME}, choose File > Stop Daemon & Quit, then click Retry. Cancel leaves everything as it is." /SD IDCANCEL IDRETRY checkDaemon
      SetErrorLevel 2
      Quit
    ${endif}
    FileClose $0
  ${endif}
  ClearErrors
  Pop $0
!macroend
