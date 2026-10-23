; LarkTunnel desktop installer (Inno Setup 6).
; Build with:  installer\make-installer.bat   (builds the exe first, then this)
;   or:        ISCC.exe /DAppVersion=2.2.0 installer\LarkTunnel.iss
;
; Design:
;   * per-user install, NO admin rights: %LOCALAPPDATA%\Programs\LarkTunnel
;   * same AppId every version -> running a newer setup upgrades in place
;     (closes a running LarkTunnel.exe first, replaces the program folder)
;   * user data is NOT in the program folder: %APPDATA%\LarkTunnel keeps the
;     授权码, settings and logs across upgrades and uninstalls
;   * Start-menu shortcut always, desktop shortcut on by default

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#define AppName "LarkTunnel"
#define AppTitle "LarkTunnel 到仓核对台"
#define SrcDir "..\webapp\dist\LarkTunnel"

[Setup]
AppId={{6E4B7C1A-2F3D-4B8E-9A61-5C0D7E2B4F93}
AppName={#AppTitle}
AppVersion={#AppVersion}
AppVerName={#AppTitle} {#AppVersion}
AppPublisher=LarkTunnel
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppTitle}
DisableProgramGroupPage=yes
DisableDirPage=auto
DisableReadyPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\release
OutputBaseFilename=LarkTunnel-Setup-v{#AppVersion}
SetupIconFile=..\webapp\static\larktunnel.ico
UninstallDisplayIcon={app}\LarkTunnel.exe
UninstallDisplayName={#AppTitle}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=force
RestartApplications=no

[Messages]
WelcomeLabel1=安装 [name]
WelcomeLabel2=将安装 [name/ver]。%n%n如果已安装旧版本，会直接覆盖升级，授权码和设置都会保留。
FinishedHeadingLabel=安装完成
FinishedLabel=[name] 已安装。首次启动请粘贴管理员发给你的授权码（LT- 开头）。
ClickFinish=点「Finish」退出安装程序。

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "快捷方式："

[Files]
Source: "{#SrcDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
; drop files from the previous version that no longer exist in this one
Type: filesandordirs; Name: "{app}\_internal"

[Icons]
Name: "{autoprograms}\{#AppTitle}"; Filename: "{app}\LarkTunnel.exe"; WorkingDir: "{app}"
Name: "{autoprograms}\{#AppTitle} 使用说明"; Filename: "{app}\使用说明.txt"
Name: "{autodesktop}\{#AppTitle}"; Filename: "{app}\LarkTunnel.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\LarkTunnel.exe"; Description: "立即启动 {#AppTitle}"; Flags: nowait postinstall skipifsilent

[Code]
// Close a running LarkTunnel.exe before files are replaced (upgrade path).
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM LarkTunnel.exe', '',
       SW_HIDE, ewWaitUntilTerminated, Code);
  Sleep(800);
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Code: Integer;
begin
  if CurUninstallStep = usUninstall then
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM LarkTunnel.exe', '',
         SW_HIDE, ewWaitUntilTerminated, Code);
end;
