; Only a manual per-user install. Read our own browser metadata without
; changing Mark of the Web. Never store a URL or pass it to a shell.
!macro customInstall
  ${If} $installMode == "CurrentUser"
    Push $0
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\cli\mcp-path.ps1"'
    Pop $0
    ${If} $0 != 0
      DetailPrint "fabPlane MCP PATH update failed ($0)"
    ${EndIf}
    Pop $0
  ${EndIf}
  ${IfNot} ${Silent}
  ${AndIf} $installMode == "CurrentUser"
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    ClearErrors
    FileOpen $0 "$EXEPATH:Zone.Identifier" r
    IfErrors fp_done
    fp_read:
      FileRead $0 $1
      IfErrors fp_close
      StrCpy $2 $1 47
      StrCmpS $2 "HostUrl=https://downloads.fabplane.com/desktop/" 0 fp_read
      StrCpy $2 0
    fp_scan:
      StrCpy $3 $1 11 $2
      StrCmpS $3 "" fp_close
      StrCmpS $3 ".exe?fp_dl=" fp_found
      IntOp $2 $2 + 1
      Goto fp_scan
    fp_found:
      IntOp $2 $2 + 11
      StrCpy $3 $1 32 $2
      IntOp $2 $2 + 32
      StrCpy $4 $1 1 $2
      StrCmp $4 "&" fp_validate
      StrCmp $4 "$\r" fp_validate
      StrCmp $4 "$\n" fp_validate
      StrCmp $4 "" fp_validate fp_close
    fp_validate:
      StrLen $2 $3
      IntCmp $2 32 0 fp_close fp_close
      StrCpy $2 0
    fp_next:
      StrCpy $4 $3 1 $2
      StrCmp $4 "" fp_store
      StrCpy $1 "0123456789abcdef"
    fp_hex:
      StrCmp $1 "" fp_close
      Push $1
      StrCpy $1 $1 1
      StrCmpS $1 $4 fp_ok
      Pop $1
      StrCpy $1 $1 "" 1
      Goto fp_hex
    fp_ok:
      Pop $1
      IntOp $2 $2 + 1
      Goto fp_next
    fp_store:
      FileOpen $1 "$INSTDIR\resources\core\download-id" w
      IfErrors fp_close
      FileWrite $1 $3
      FileClose $1
    fp_close:
      FileClose $0
    fp_done:
      ClearErrors
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
  ${EndIf}
!macroend

!macro customUnInstall
  ${If} $installMode == "CurrentUser"
    Push $0
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\cli\mcp-path.ps1" -Remove'
    Pop $0
    ${If} $0 != 0
      DetailPrint "fabPlane MCP PATH update failed ($0)"
    ${EndIf}
    Pop $0
  ${EndIf}
!macroend
