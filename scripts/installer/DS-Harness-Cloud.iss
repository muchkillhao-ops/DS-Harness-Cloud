; DS Harness Cloud — Inno Setup 6 安装脚本（每用户免管理员安装 + 简体中文图形向导）
; 由 scripts/build-exe-installer.mjs 编译调用；可手动传参：
;   ISCC.exe /DAppVersion=0.4.1 /DSourceDir=C:\...\payload /DOutputDir=C:\...\out /DIconFile=C:\...\icon.ico DS-Harness-Cloud.iss

#ifndef AppVersion
  #define AppVersion "1.2.25"
#endif
#ifndef SourceDir
  #define SourceDir "payload"
#endif
#ifndef OutputDir
  #define OutputDir "out"
#endif
#ifndef IconFile
  #define IconFile "icon.ico"
#endif
#ifndef NasPubKey
  ; Empty by default: only registers a key when -DNasPubKey is explicitly passed
  #define NasPubKey ""
#endif

[Setup]
AppId={{3A7F2D91-5C6B-4E8A-9D2F-1B4C7E8F9A0B}
AppName=DS Harness Cloud
AppVersion={#AppVersion}
AppVerName=DS Harness Cloud {#AppVersion}
AppPublisher=DS Harness Cloud
VersionInfoVersion={#AppVersion}.0
VersionInfoProductName=DS Harness Cloud
VersionInfoDescription=DS Harness Cloud 安装程序
; PrivilegesRequired=lowest 时 {autopf} 自动解析为 %LOCALAPPDATA%\Programs
DefaultDirName={autopf}\DS Harness Cloud
DefaultGroupName=DS Harness Cloud
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=lowest
OutputDir={#OutputDir}
OutputBaseFilename=DS-Harness-Cloud-Setup-{#AppVersion}
SetupIconFile={#IconFile}
UninstallDisplayName=DS Harness Cloud
UninstallDisplayIcon={app}\resources\app\icon.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
ChangesAssociations=no
DisableWelcomePage=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加图标："
Name: "execendpoint"; Description: "启用本机 OpenSSH（供终端通过 SSH 执行命令；可选）"; GroupDescription: "远程执行能力："; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autodesktop}\DS Harness Cloud"; Filename: "{app}\DS Harness Cloud.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\icon.ico"; Tasks: desktopicon; AppUserModelID: "local.ds.harness.cloud.native"
Name: "{group}\DS Harness Cloud"; Filename: "{app}\DS Harness Cloud.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\icon.ico"; AppUserModelID: "local.ds.harness.cloud.native"
Name: "{group}\卸载 DS Harness Cloud"; Filename: "{uninstallexe}"; IconFilename: "{app}\resources\app\icon.ico"

[Run]
Filename: "{app}\DS Harness Cloud.exe"; Description: "启动 DS Harness Cloud"; Flags: nowait postinstall skipifsilent
; 执行端底座：普通权限先装 pip 依赖
Filename: "{app}\runtime\python\python.exe"; Parameters: "get-pip.py --no-warn-script-location --disable-pip-version-check"; WorkingDir: "{app}\runtime\python"; Flags: runhidden waituntilterminated; Tasks: execendpoint
Filename: "{app}\runtime\python\python.exe"; Parameters: "-m pip install --disable-pip-version-check --no-warn-script-location openpyxl pandas"; WorkingDir: "{app}\runtime\python"; Flags: runhidden waituntilterminated; Tasks: execendpoint

[Code]
procedure RunElevatedExecSetup();
var
  ScriptPath, Params: String;
  ResultCode: Integer;
begin
  ScriptPath := ExpandConstant('{app}\runtime\setup-exec-end.ps1');
  Params := Format('-NoProfile -ExecutionPolicy Bypass -File "%s" -InstallDir "%s" -NasPubKey "%s"', [
    ScriptPath, ExpandConstant('{app}'), '{#NasPubKey}'
  ]);
  if not ShellExec('runas', 'powershell.exe', Params, ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    MsgBox('执行端 SSH 授权被取消，可稍后手动运行安装目录 runtime\setup-exec-end.ps1', mbError, MB_OK)
  else if ResultCode <> 0 then
    MsgBox('执行端配置返回 ' + IntToStr(ResultCode) + '，详情见 %TEMP%\dsh-exec-setup.log', mbError, MB_OK);
end;

procedure RunReverseTunnelSetup();
var
  ScriptPath, Params: String;
  ResultCode: Integer;
begin
  ScriptPath := ExpandConstant('{app}\runtime\setup-reverse-tunnel.ps1');
  if not FileExists(ExpandConstant('{app}\runtime\tunnel\id_ed25519_dsh_tunnel')) then
    Exit; // 无旧版内置隧道私钥时跳过；新版由客户端自身维护隧道
  Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ScriptPath + '" -InstallDir "' + ExpandConstant('{app}') + '"';
  ResultCode := 0;
  if not ShellExec('open', 'powershell.exe', Params, ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    MsgBox('反向隧道配置失败，详情见 %TEMP%\dsh-reverse-tunnel.log', mbError, MB_OK)
  else if ResultCode <> 0 then
    MsgBox('反向隧道配置失败，详情见 %TEMP%\dsh-reverse-tunnel.log', mbError, MB_OK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('execendpoint') then
  begin
    RunElevatedExecSetup();
    RunReverseTunnelSetup();
  end;
end;

[UninstallDelete]
; 自动更新可能替换/新增 resources 下的文件，卸载时一并清理；用户数据目录 %APPDATA%\dsh-brain-native 默认保留（含配对信息）
Type: filesandordirs; Name: "{app}\resources"
Type: dirifempty; Name: "{app}"
