# DSH Brain Native v2 auto-assembly script (PowerShell 5.1 compatible, in-place install)
# 用法：
#   .\setup.ps1                 下载/解压 Electron -> 原地组装到本文件夹 -> 建快捷方式 -> 启动
#   .\setup.ps1 -NoStart        只组装，不启动
#   .\setup.ps1 -NoStart -NoShortcut  只组装（测试用）
param(
  [switch]$NoStart,
  [switch]$NoShortcut
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

$electronVersion = '44.11.5'
$electronSha256 = '2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af'
$electronZip = Join-Path $env:TEMP "electron-v$electronVersion-win32-x64.zip"
$localZip = Join-Path $here "electron-v$electronVersion-win32-x64.zip"

if (Test-Path -LiteralPath $localZip) {
  Write-Host "[1/4] 使用本地 Electron 运行时：$localZip"
  $electronZip = $localZip
} else {
  Write-Host "[1/4] 下载 Electron 运行时（npmmirror 国内 CDN）..."
  if (-not (Test-Path -LiteralPath $electronZip) -or (Get-Item -LiteralPath $electronZip).Length -lt 100MB) {
    $url = "https://registry.npmmirror.com/-/binary/electron/$electronVersion/electron-v$electronVersion-win32-x64.zip"
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
      curl.exe -L --fail --retry 3 -o $electronZip $url
    } else {
      Invoke-WebRequest -Uri $url -OutFile $electronZip -UseBasicParsing
    }
  }
}

if (-not (Test-Path -LiteralPath $electronZip)) {
  throw "Electron 运行时不存在：$electronZip"
}
$hash = (Get-FileHash -LiteralPath $electronZip -Algorithm SHA256).Hash.ToLower()
if ($hash -ne $electronSha256) {
  throw "Electron 运行时 SHA256 校验失败。期望 $electronSha256，实际 $hash"
}

$dest = $here
$programFilesDirs = @($env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ }
foreach ($pf in $programFilesDirs) {
  if ($dest.StartsWith($pf, [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-Warning "当前安装目录在 $pf 下。Program Files 写入需要管理员权限，会导致后续客户端自动更新替换 resources\app 失败；建议放在用户目录（如 %LOCALAPPDATA%\Programs\DS Harness Cloud 或桌面\DS Harness Cloud）下。"
  }
}

Write-Host "[2/4] 解压运行时到当前文件夹（原地安装，不再套子目录）..."
$running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($dest + '\', [System.StringComparison]::OrdinalIgnoreCase) }
if ($running) {
  throw "当前目录下还有正在运行的客户端（PID: $($running.Id -join ', ')），请先完全退出客户端（右键托盘图标 -> 退出客户端）再运行安装。"
}
Expand-Archive -LiteralPath $electronZip -DestinationPath $dest -Force

$exeName = 'DS Harness Cloud.exe'
$exePath = Join-Path $dest $exeName
if (Test-Path -LiteralPath (Join-Path $dest 'electron.exe')) {
  Move-Item -LiteralPath (Join-Path $dest 'electron.exe') -Destination $exePath -Force
}
if (-not (Test-Path -LiteralPath $exePath)) {
  throw "运行时解压后未找到 electron.exe（无法改名为 $exeName）：$dest"
}

Write-Host "[3/4] 组装应用到 resources\app（主程序改名为 $exeName）..."
Remove-Item -LiteralPath (Join-Path $dest 'resources\default_app.asar') -Force -ErrorAction SilentlyContinue

$appDest = Join-Path $dest 'resources\app'
if (Test-Path -LiteralPath $appDest) {
  Remove-Item -LiteralPath $appDest -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $appDest | Out-Null
Copy-Item -Path (Join-Path $here 'app\*') -Destination $appDest -Recurse -Force

# 解除 Mark-of-the-Web，避免本地 PowerShell 脚本被执行策略拦截
Get-ChildItem -LiteralPath $dest -Recurse -File -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue

Write-Host "[4/4] 完成"
if (-not $NoShortcut) {
  # main.js 里 app.setAppUserModelId('local.ds.harness.cloud.native')：快捷方式必须写入同一 AUMID，
  # 否则 Windows 任务栏按 AUMID 匹配快捷方式失败会回退成 electron.exe 默认原子图标，通知也会显示成 Electron。
  $aumidCs = @"
using System;
using System.Runtime.InteropServices;
public static class DshShortcutAumid {
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PROPERTYKEY { public Guid fmtid; public uint pid; }
    [StructLayout(LayoutKind.Sequential, Pack = 8)]
    public struct PROPVARIANT { public ushort vt; public ushort r1, r2, r3; public IntPtr val; }
    [DllImport("propsys.dll", CharSet = CharSet.Unicode)]
    public static extern int PSGetPropertyKeyFromName(string name, out PROPERTYKEY key);
    [DllImport("ole32.dll")]
    public static extern int PropVariantClear(ref PROPVARIANT pv);
    [ComImport, Guid("0000010b-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPersistFile {
        void GetClassID(out Guid c); [PreserveSig] int IsDirty();
        void Load([MarshalAs(UnmanagedType.LPWStr)] string f, uint m);
        void Save([MarshalAs(UnmanagedType.LPWStr)] string f, [MarshalAs(UnmanagedType.Bool)] bool r);
        void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string f);
        void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string f);
    }
    [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore { uint GetCount(); void GetAt(uint i, out PROPERTYKEY k); void GetValue(ref PROPERTYKEY k, out PROPVARIANT v); void SetValue(ref PROPERTYKEY k, ref PROPVARIANT v); void Commit(); }
    public static void Set(string path, string aumid) {
        object o = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046")));
        ((IPersistFile)o).Load(path, 2);
        IPropertyStore ps = (IPropertyStore)o;
        PROPERTYKEY pk; PSGetPropertyKeyFromName("System.AppUserModel.ID", out pk);
        PROPVARIANT pv = new PROPVARIANT(); pv.vt = 31; pv.val = Marshal.StringToCoTaskMemUni(aumid);
        try { ps.SetValue(ref pk, ref pv); ps.Commit(); ((IPersistFile)o).Save(path, true); } finally { PropVariantClear(ref pv); }
        Marshal.ReleaseComObject(o); GC.Collect(); GC.WaitForPendingFinalizers();
    }
}
"@
  if (-not ([System.Management.Automation.PSTypeName]'DshShortcutAumid').Type) {
    Add-Type -TypeDefinition $aumidCs -Language CSharp
  }
  $aumidVal = 'local.ds.harness.cloud.native'
  $ws = New-Object -ComObject WScript.Shell
  foreach ($lnkPath in @(
    [IO.Path]::Combine($env:USERPROFILE, 'Desktop', 'DS Harness Cloud.lnk'),
    (Join-Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs') 'DS Harness Cloud.lnk')
  )) {
    $s = $ws.CreateShortcut($lnkPath)
    $s.TargetPath = $exePath
    $s.WorkingDirectory = $dest
    $s.IconLocation = (Join-Path $dest 'resources\app\icon.ico') + ',0'
    $s.Save()
    [DshShortcutAumid]::Set($lnkPath, $aumidVal)
  }
  Write-Host "桌面快捷方式已创建：DS Harness Cloud"
}

Write-Host "安装目录：$dest"
if (-not $NoStart) {
  Start-Process -FilePath $exePath -WorkingDirectory $dest
}
