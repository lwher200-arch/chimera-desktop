# Windows PowerShell 5.1. Received through -Command from the packaged main process.
# No user input is evaluated as script. Only edit RT_ICON and RT_GROUP_ICON on a copy.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$job = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json
$parent = Get-Process -Id $job.parent
$exe = $job.exe
if ($parent.Path -ne $exe) { throw 'Unexpected executable' }
$tmp = $job.tmp
$backup = $exe + '.pre-icon.bak'
$copied = $false
$ready = $false

function Digest($file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
try {
    if ([IO.File]::Exists($backup)) { throw 'Icon backup already exists' }
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CommunityIcon {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr BeginUpdateResource(string file, bool deleteAll);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool UpdateResource(IntPtr h, IntPtr type, IntPtr id, ushort lang, byte[] data, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool EndUpdateResource(IntPtr h, bool discard);

    static void Write(IntPtr h, int type, int id, byte[] bytes) {
        if (!UpdateResource(h, (IntPtr)type, (IntPtr)id, 1033, bytes, (uint)bytes.Length))
            throw new Win32Exception();
    }

    public static void Apply(string copy, byte[] ico) {
        int[] sizes = {16,20,24,32,40,48,64,96,128,256};
        if (BitConverter.ToUInt32(ico,0) != 65536 || BitConverter.ToUInt16(ico,4) != sizes.Length)
            throw new InvalidDataException();
        byte[] group = new byte[6 + sizes.Length * 14];
        Array.Copy(ico, group, 6);
        IntPtr h = BeginUpdateResource(copy, false);
        if (h == IntPtr.Zero) throw new Win32Exception();
        bool done = false;
        try {
            int offset = 6 + sizes.Length * 16;
            for (int i = 0; i < sizes.Length; ++i) {
                int p = 6 + i * 16, q = 6 + i * 14;
                int length = BitConverter.ToInt32(ico,p+8);
                if (ico[p] != sizes[i] % 256 || ico[p+1] != ico[p] ||
                    BitConverter.ToInt32(ico,p+12) != offset || length < 24 || length > ico.Length - offset ||
                    BitConverter.ToUInt32(ico,offset) != 0x474e5089) throw new InvalidDataException();
                byte[] png = new byte[length];
                Array.Copy(ico,offset,png,0,length);
                Write(h,3,i+1,png);
                Array.Copy(ico,p,group,q,12);
                group[q+12] = (byte)(i+1);
                offset += length;
            }
            if (offset != ico.Length) throw new InvalidDataException();
            Write(h,14,1,group);
            done = true;
        } finally {
            if (!EndUpdateResource(h,!done)) throw new Win32Exception();
        }
    }
}
'@
    [IO.File]::Copy($exe, $tmp, $false)
    $copied = $true
    if ((Digest $tmp) -ne $job.hash) { throw 'Source changed' }
    [CommunityIcon]::Apply($tmp, [Convert]::FromBase64String($job.icon))
    $next = Digest $tmp
    if (!$next -or $next -eq $job.hash) { throw 'No new icon' }

    [Console]::WriteLine($next)
    $ready = $true
} finally {
    if ($copied -and !$ready) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
}
