'use strict';

const path = require('node:path').win32;
const exec = require('node:util').promisify(require('node:child_process').execFile);

// Use the unexpanded HKCU value (never the merged process PATH). Keep the
// existing kind, spelling and order. Only undo our own exact insertion.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$folder = $env:CHIMERA_GIT_CMD
$enable = $env:CHIMERA_GIT_ENABLE -eq '1'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$meta = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\ChimeraDesktop\Git')
try {
  function RawPath { $key.GetValue('Path', $null, 'DoNotExpandEnvironmentNames') }
  $before = RawPath
  $kind = if ($null -eq $before) { 'ExpandString' } else { $key.GetValueKind('Path').ToString() }
  if ($kind -notin 'String','ExpandString') { throw 'Unexpected PATH type' }
  $parts = @(([string]$before).Split(';'))
  $owner = $meta.GetValue('Added')
  if ($enable) {
    if (!(Test-Path -LiteralPath (Join-Path $folder 'git.exe') -PathType Leaf)) { throw 'Missing git.exe' }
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
  if (!$enable) { $meta.DeleteValue('Added'); $meta.DeleteValue('WasMissing',$false) }
} finally { $key.Close(); $meta.Close() }
try {
  Add-Type -Namespace Chimera -Name Notify -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("user32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr w,uint m,IntPtr p,string s,uint f,uint t,out IntPtr r);'
  $r = [IntPtr]::Zero
  [void][Chimera.Notify]::SendMessageTimeout([IntPtr]65535,26,[IntPtr]::Zero,'Environment',2,1000,[ref]$r)
} catch { } # Sign-in reloads HKCU even when desktop broadcasts are unavailable.
Write-Output 'changed'
`;

async function updatePath(folder, enable) {
  if (!/^[a-z]:\\/i.test(folder) || /[%;\r\n"]/.test(folder)) throw Error('Git 目录不能加入 PATH');
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await exec(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 30000, cwd: process.env.SystemRoot,
    env: { ...process.env, CHIMERA_GIT_CMD: folder, CHIMERA_GIT_ENABLE: enable ? '1' : '0' },
  }).catch(() => { throw Error('Windows 用户 PATH 更新失败，请重试。'); });
  return stdout.trim();
}

module.exports = { updatePath };
