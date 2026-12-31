# Run by Electron's relauncher after the old program has closed.
$ErrorActionPreference = 'Stop'
$exe = $job.exe
$tmp = $job.tmp
$backup = $exe + '.pre-icon.bak'
$installed = $false
$info = [Diagnostics.ProcessStartInfo]::new($exe, $job.args)
$info.UseShellExecute = $false
$info.EnvironmentVariables['CHIMERA_ICON_RESTART'] = '1'
function Digest($file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
try {
    if ((Digest $tmp) -ne $job.next) { throw 'Candidate changed' }
    for ($i=0; $i -lt 6; ++$i) {
        if ((Digest $exe) -ne $job.hash -or [IO.File]::Exists($backup)) { throw 'Unexpected install' }
        try {
            [IO.File]::Replace($tmp, $exe, $backup)
            $installed = $true
            break
        } catch [IO.IOException] {
            if ($i -eq 5) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CommunityShell {
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    public static extern void SHChangeNotify(int change, uint flags, string file, IntPtr unused);
}
'@
    [CommunityShell]::SHChangeNotify(0x2000, 5, $exe, [IntPtr]::Zero)
} finally {
    try {
        $current = Digest $exe
        if ($current -ne $job.next -and $current -ne $job.hash) { throw 'Install changed' }
        [void][Diagnostics.Process]::Start($info)
    } catch {
        if ((Digest $backup) -ne $job.hash) { throw }
        if (![IO.File]::Exists($exe)) {
            [IO.File]::Move($backup, $exe)
        } elseif ($installed -and (Digest $exe) -eq $job.next) {
            [IO.File]::Replace($backup, $exe, $tmp)
        } else { throw }
        [void][Diagnostics.Process]::Start($info)
    } finally {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
}
