param(
    [ValidateSet('start', 'stop', 'restart')]
    [string]$Action = 'start',
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$appUrl = 'http://127.0.0.1:8013'
$portable = $env:XYNC_3D_COMFY_DIR
if (-not $portable) { $portable = Join-Path $PSScriptRoot '..\ComfyUI_windows_portable_nvidia\ComfyUI_windows_portable' }
$python = Join-Path ([IO.Path]::GetFullPath($portable)) 'python_embeded\python.exe'
function Get-App {
    try {
        $state = Invoke-RestMethod "$appUrl/status" -TimeoutSec 2
        if ($state.app -eq 'xync-image-3d') { return $state }
    } catch { }
}
if ($Action -in 'stop', 'restart') {
    if (Get-App) {
        Invoke-RestMethod "$appUrl/shutdown" -Method Post -TimeoutSec 5 | Out-Null
        $deadline = (Get-Date).AddSeconds(30)
        while ((Get-App) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
        if (Get-App) { throw 'Xync-image-3d did not stop. See server.err.log.' }
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-NetTCPConnection -LocalPort 8192 -State Listen -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 250
        }
    }
    if ($Action -eq 'stop') { Write-Host 'Xync-image-3d stopped.'; return }
}
if (-not (Get-App)) {
    if (-not (Test-Path -LiteralPath $python)) { throw "ComfyUI Portable Python was not found: $python" }
    $script = Join-Path $PSScriptRoot 'server.py'
    $process = Start-Process -FilePath $python -ArgumentList @('-s', ('"' + $script + '"')) -WorkingDirectory $PSScriptRoot `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $PSScriptRoot 'server.log') `
        -RedirectStandardError (Join-Path $PSScriptRoot 'server.err.log')
    $deadline = (Get-Date).AddSeconds(25)
    while (-not (Get-App) -and -not $process.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    if (-not (Get-App)) { throw 'Xync-image-3d did not start. See server.err.log.' }
}
Write-Host "Xync-image-3d is running at $appUrl"
if (-not $NoBrowser) { Start-Process $appUrl }
