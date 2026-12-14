# 一次性：把 UPM-ID 账号密码用 Windows DPAPI 加密后存到本机
# 只有当前 Windows 用户能解密，文件拷走也用不了。
$ErrorActionPreference = 'Stop'
$out = Join-Path $PSScriptRoot 'pb-credential.xml'

Write-Host ''
Write-Host '=== UPM-ID credentials (encrypted locally, never shown again) ===' -ForegroundColor Cyan
$user = Read-Host 'UPM-ID username'
$secure = Read-Host 'UPM-ID password' -AsSecureString

$cred = New-Object System.Management.Automation.PSCredential($user, $secure)
$cred | Export-Clixml -Path $out
Write-Host ''
Write-Host "Saved to: $out" -ForegroundColor Green
Write-Host 'Run again to replace.' -ForegroundColor DarkGray