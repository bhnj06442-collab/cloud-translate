; ============================================================
;  云端翻译 安装程序（NSIS 3 / Unicode）
;  由 build/build-win.js 调用：makensis -INPUTCHARSET UTF8 ...
; ============================================================

Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif
!ifndef APP_VERSION4
  !define APP_VERSION4 "1.0.0.0"
!endif

!define APP_NAME        "云端翻译"
!define APP_NAME_EN     "Cloud Translate"
!define APP_PUBLISHER   "Cloud Translate Studio"
!define APP_EXE         "CloudTranslate.exe"
!define APP_DIRNAME     "CloudTranslate"
!define APP_UNINST_KEY  "Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudTranslate"
!define APP_HOME_KEY    "Software\CloudTranslate"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$PROGRAMFILES64\${APP_DIRNAME}"
InstallDirRegKey HKLM "${APP_HOME_KEY}" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
SetCompressorDictSize 64
BrandingText "${APP_NAME} ${APP_VERSION} 安装程序"
XPStyle on

; ---------- 版本资源 ----------
VIProductVersion "${APP_VERSION4}"
VIAddVersionKey /LANG=2052 "ProductName"     "${APP_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APP_NAME} 安装程序"
VIAddVersionKey /LANG=2052 "CompanyName"     "${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "LegalCopyright"  "Copyright (c) 2026 ${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileVersion"     "${APP_VERSION4}"
VIAddVersionKey /LANG=2052 "ProductVersion"  "${APP_VERSION4}"

; ---------- 界面 ----------
!define MUI_ABORTWARNING
!define MUI_ICON   "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_WELCOMEFINISHPAGE_BITMAP   "${WELCOME_BMP}"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${WELCOME_BMP}"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "${HEADER_BMP}"
!define MUI_HEADERIMAGE_RIGHT
!define MUI_COMPONENTSPAGE_SMALLDESC

!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${APP_NAME} ${APP_VERSION}"
!define MUI_WELCOMEPAGE_TEXT "云端翻译是一个赛博科技蓝风格的多语言翻译工作台。$\r$\n$\r$\n安装程序会把程序文件写入你的电脑，并创建开始菜单快捷方式。$\r$\n$\r$\n点击“下一步”继续。"

!define MUI_FINISHPAGE_TITLE "${APP_NAME} 安装完成"
!define MUI_FINISHPAGE_TEXT "${APP_NAME} ${APP_VERSION} 已成功安装到：$\r$\n$INSTDIR$\r$\n$\r$\n你可以从开始菜单或桌面快捷方式启动它。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即运行 ${APP_NAME}"

!define MUI_UNCONFIRMPAGE_TEXT_TOP "即将从你的电脑中移除 ${APP_NAME}。"
!define MUI_UNCONFIRMPAGE_TEXT_LOCATION "卸载位置"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_WELCOME
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

; ---------- 初始化 ----------
Function .onInit
  SetShellVarContext all
  ; 更新安装可能由旧版应用启动，先结束残留进程，避免覆盖文件时出现“无法打开要写入的文件”。
  nsExec::ExecToLog '"$SYSDIR\\taskkill.exe" /IM "${APP_EXE}" /F /T'
  Sleep 800
  ReadRegStr $0 HKLM "${APP_UNINST_KEY}" "UninstallString"
  ${If} $0 != ""
    MessageBox MB_ICONQUESTION|MB_YESNO "检测到 ${APP_NAME} 已安装。是否先卸载旧版本再继续？" IDYES uninst IDNO cont
    uninst:
      ReadRegStr $1 HKLM "${APP_HOME_KEY}" "InstallDir"
      ${If} $1 == ""
        StrCpy $1 $INSTDIR
      ${EndIf}
      ExecWait '"$1\Uninstall.exe" /S _?=$1'
      Delete "$1\Uninstall.exe"
      RMDir "$1"
    cont:
  ${EndIf}
FunctionEnd

; ---------- 安装区段 ----------
Section "${APP_NAME} 程序文件 (必需)" SEC_MAIN
  SectionIn RO
  SetShellVarContext all
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File /r "${APP_DIR}\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  WriteRegStr   HKLM "${APP_HOME_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr   HKLM "${APP_HOME_KEY}" "Version"    "${APP_VERSION}"
  WriteRegStr   HKLM "${APP_UNINST_KEY}" "DisplayName"     "${APP_NAME}"
  WriteRegStr   HKLM "${APP_UNINST_KEY}" "DisplayVersion"  "${APP_VERSION}"
  WriteRegStr   HKLM "${APP_UNINST_KEY}" "Publisher"       "${APP_PUBLISHER}"
  WriteRegStr   HKLM "${APP_UNINST_KEY}" "DisplayIcon"     "$INSTDIR\${APP_EXE}"
  WriteRegStr   HKLM "${APP_UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr   HKLM "${APP_UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr   HKLM "${APP_UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKLM "${APP_UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${APP_UNINST_KEY}" "NoRepair" 1

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKLM "${APP_UNINST_KEY}" "EstimatedSize" "$0"

  WriteRegStr HKLM "Software\${APP_DIRNAME}\Capabilities" "ApplicationName" "${APP_NAME}"
  WriteRegStr HKLM "Software\${APP_DIRNAME}\Capabilities" "ApplicationDescription" "云端翻译 多语言翻译工作台"
SectionEnd

Section "创建桌面快捷方式" SEC_DESKTOP
  SetShellVarContext all
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
SectionEnd

Section "创建开始菜单快捷方式" SEC_STARTMENU
  SetShellVarContext all
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe"
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_MAIN}      "云端翻译 主程序及其运行库文件，约 270 MB。"
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_DESKTOP}   "在桌面创建「云端翻译」快捷方式。"
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_STARTMENU} "在开始菜单创建「云端翻译」程序组。"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; ---------- 卸载 ----------
Function un.onInit
  SetShellVarContext all
FunctionEnd

Section "Uninstall"
  SetShellVarContext all

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk"
  RMDir  "$SMPROGRAMS\${APP_NAME}"

  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.*"
  RMDir /r "$INSTDIR"

  DeleteRegKey HKLM "${APP_UNINST_KEY}"
  DeleteRegKey HKLM "${APP_HOME_KEY}"
  DeleteRegKey HKLM "Software\${APP_DIRNAME}"

  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
SectionEnd
