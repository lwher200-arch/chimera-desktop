'use strict';

const path = require('node:path').win32;
const exec = require('node:util').promisify(require('node:child_process').execFile);

// PowerShell inherits a snapshot of its parent's environment. Rebuild the
// login PATH from persistent values, independently of Electron and WSL.
const common = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$system = [Microsoft.Win32.Registry]::LocalMachine
$user = [Microsoft.Win32.Registry]::CurrentUser
$systemKey = 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
$metaKey = 'Software\ChimeraDesktop\Git'
$programs = [Environment]::GetFolderPath('ProgramFiles')
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
function LoginGit {
  $env:Path = @([Environment]::GetEnvironmentVariable('Path','Machine'),[Environment]::GetEnvironmentVariable('Path','User')) -join ';'
  $env:Path = (@($env:Path.Split(';') | Where-Object { $_.Trim().Trim('"') -match '^[A-Za-z]:[\\/]' }) -join ';')
  (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
`;

const inspect = common + String.raw`
$mine = $user.OpenSubKey($metaKey)
$shared = $system.OpenSubKey($metaKey)
$machine = $admin -and !($mine -and $mine.GetValue('Added'))
$scope = if ($machine) { $shared } else { $mine }
$owned = if ($scope) { $scope.GetValue('Added') }
$disabled = ($mine -and $mine.GetValue('Disabled')) -or ($shared -and $shared.GetValue('Disabled'))
$installed = Join-Path $programs 'Git\cmd\git.exe'
if (!$machine -and !(Test-Path -LiteralPath $installed -PathType Leaf)) {
  $installed = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\Git\cmd\git.exe'
}
if (!(Test-Path -LiteralPath $installed -PathType Leaf)) { $installed = $null }
@{ file = LoginGit; machine = $machine; programs = $programs; installed = $installed;
   owned = [string]$owned; disabled = [bool]$disabled; needsAdmin = !$admin -and !$owned -and [bool]($shared -and $shared.GetValue('Added')) } | ConvertTo-Json -Compress
`;

// Keep unexpanded entries, type, spelling and order. Only undo our insertion.
const script = common + String.raw`
$folder = $env:CHIMERA_GIT_CMD
$enable = $env:CHIMERA_GIT_ENABLE -eq '1'
if ($env:CHIMERA_GIT_MACHINE -eq '1') {
  if (!$admin) { throw 'Administrator required' }
  if ($enable -and $folder -ne (Join-Path $programs 'Git\cmd') -and
      $folder -ne (Join-Path $programs 'ChimeraGit\git-tools\MinGit-${require('./windowsGit').version}\cmd')) { throw 'Invalid system Git folder' }
  $key = $system.OpenSubKey($systemKey,$true)
  $meta = $system.CreateSubKey($metaKey)
} else {
  $key = $user.CreateSubKey('Environment')
  $meta = $user.CreateSubKey($metaKey)
}
try {
  function RawPath { $key.GetValue('Path', $null, 'DoNotExpandEnvironmentNames') }
  $before = RawPath
  $kind = if ($null -eq $before) { 'ExpandString' } else { $key.GetValueKind('Path').ToString() }
  if ($kind -notin 'String','ExpandString') { throw 'Unexpected PATH type' }
  $parts = @(([string]$before).Split(';'))
  $owner = $meta.GetValue('Added')
  if ($enable) {
    if (!(Test-Path -LiteralPath (Join-Path $folder 'git.exe') -PathType Leaf)) { throw 'Missing git.exe' }
    $meta.DeleteValue('Disabled',$false)
    foreach ($part in $parts) {
      if ([Environment]::ExpandEnvironmentVariables($part.Trim().Trim('"')).TrimEnd('\') -eq $folder) {
        Write-Output 'present'
        return
      }
    }
    $after = if ($before) { $before + ';' + $folder } else { $folder }
    if ($after.Length -ge 32767) { throw 'PATH too long' }
  } else {
    for ($index=$parts.Length-1; $index -ge 0; $index--) { if ($parts[$index] -ceq $folder) { break } }
    if ($owner -cne $folder -or $index -lt 0) { Write-Output 'unchanged'; return }
    $list = [Collections.Generic.List[string]]::new()
    for ($i=0; $i -lt $parts.Length; $i++) { if ($i -ne $index) { $list.Add($parts[$i]) } }
    $after = $list -join ';'
  }
  if ((RawPath) -cne $before) { throw 'PATH changed, retry' }
  if ($enable) {
    $meta.SetValue('Added',$folder)
    $meta.SetValue('WasMissing', [int]($null -eq $before))
  }
  if (!$enable -and !$after -and $meta.GetValue('WasMissing') -eq 1) {
    $key.DeleteValue('Path')
  } else {
    $key.SetValue('Path',$after,[Microsoft.Win32.RegistryValueKind]$kind)
  }
  if (!$enable) { $meta.DeleteValue('Added'); $meta.DeleteValue('WasMissing',$false); $meta.SetValue('Disabled',1) }
} finally { $key.Close(); $meta.Close() }
try {
  Add-Type -Namespace Chimera -Name Notify -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("user32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr w,uint m,IntPtr p,string s,uint f,uint t,out IntPtr r);'
  $r = [IntPtr]::Zero
  [void][Chimera.Notify]::SendMessageTimeout([IntPtr]65535,26,[IntPtr]::Zero,'Environment',2,1000,[ref]$r)
} catch { } # Sign-in reloads PATH even when desktop broadcasts are unavailable.
Write-Output 'changed'
`;

const powershell = () => path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
async function run(command, env = process.env) {
  const { stdout } = await exec(powershell(), ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 45000, cwd: process.env.SystemRoot, env });
  return stdout.trim();
}

async function inspectPath() {
  try {
    return JSON.parse(await run(inspect));
  } catch { throw Error('无法检查 Windows PowerShell 的 Git 环境，请重试。'); }
}

async function updatePath(folder, enable, machine = false) {
  if (!/^[a-z]:\\/i.test(folder) || /[%;\r\n"]/.test(folder)) throw Error('Git 目录不能加入 PATH');
  try {
    const status = await run(script, { ...process.env, CHIMERA_GIT_CMD: folder,
      CHIMERA_GIT_ENABLE: enable ? '1' : '0', CHIMERA_GIT_MACHINE: machine ? '1' : '0' });
    if (!['present', 'changed', 'unchanged'].includes(status)) throw Error('Unexpected PATH result');
    if (enable) {
      // Check a separate PowerShell with a freshly rebuilt PATH. Only run
      // the expected local binary, never a project or a shadowing command.
      try {
        await run(common + String.raw`
          $git = LoginGit
          if ($git -ne (Join-Path $env:CHIMERA_GIT_CMD 'git.exe')) { throw 'Unexpected Git path' }
          if ((& $git --version) -notlike 'git version *' -or $LASTEXITCODE -ne 0) { throw 'Git failed' }
        `, { ...process.env, CHIMERA_GIT_CMD: folder });
      } catch {
        if (status === 'changed') await updatePath(folder, false, machine);
        throw Error('Git verification failed');
      }
    }
    const parts = (process.env.Path || '').split(';');
    const matches = p => p.toLowerCase() === folder.toLowerCase();
    if (enable && !parts.some(matches)) process.env.Path = [...parts, folder].join(';');
    if (!enable && status === 'changed') process.env.Path = parts.filter(p => !matches(p)).join(';');
    return status;
  } catch { throw Error('Windows PATH 更新失败，请重试。'); }
}

module.exports = { updatePath, inspectPath };
