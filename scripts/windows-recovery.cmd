@echo off
setlocal DisableDelayedExpansion
set "CHIMERA_SOURCE=%~dp0app-v0.3.83.asar"
set "CHIMERA_DIR=%~f1"
if not defined CHIMERA_DIR set "CHIMERA_DIR=%~dp0.."
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference='Stop';" ^
  "function Digest($path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }" ^
  "$pins=@{'a343fc798a34d6677765627770b7e3a5b195bdd3ced5d2ddc29888d0ea2e893c'='0.3.72'; '82b92acddee31fa5c43ed73abd2adef2446a6d3fc4b27644bdd50074a95fc433'='0.3.82'};" ^
  "$new='@APP_SHA256@'; $src=$env:CHIMERA_SOURCE;" ^
  "if ((Digest $src) -ne $new) { throw 'Damaged recovery package. Download the official ZIP again.' }" ^
  "$dir=Get-Item -LiteralPath $env:CHIMERA_DIR;" ^
  "if (!$dir.PSIsContainer) { throw 'Drag the application folder onto Upgrade.cmd.' }" ^
  "$resources=Get-Item -LiteralPath (Join-Path $dir.FullName 'resources');" ^
  "$app=Get-Item -LiteralPath (Join-Path $resources.FullName 'app.asar');" ^
  "foreach($item in $dir,$resources,$app) { if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Use the actual installation directory.' } }" ^
  "$file=$app.FullName; $old=Digest $file;" ^
  "if ($old -eq $new) { Write-Host 'Already at 0.3.83.'; exit 0 }" ^
  "if (!$pins.ContainsKey($old)) { throw 'Expected an official 0.3.72 or 0.3.82 installation. No files replaced.' }" ^
  "if (Get-Process | Where-Object { $_.Path -and [IO.Path]::GetDirectoryName($_.Path) -eq $dir.FullName }) { throw 'Please exit Chimera and try again.' }" ^
  "$suffix=[guid]::NewGuid().ToString('N'); $tmp=$file+'.'+$suffix+'.tmp'; $bak=$file+'.v'+$pins[$old]+'.'+$suffix+'.bak';" ^
  "[IO.File]::Copy($src,$tmp,$false);" ^
  "try {" ^
  "  if ((Digest $tmp) -ne $new -or (Digest $file) -ne $old) { throw 'Files changed. No files replaced.' }" ^
  "  [IO.File]::Replace($tmp,$file,$bak);" ^
  "  if ((Digest $file) -ne $new -or (Digest $bak) -ne $old) { throw ('Check installation and backup: '+$bak) }" ^
  "  Write-Host ('Upgraded '+$pins[$old]+' to 0.3.83. Backup: '+$bak);" ^
  "} finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }"
set "code=%errorlevel%"
if not defined CHIMERA_NO_PAUSE pause
exit /b %code%
