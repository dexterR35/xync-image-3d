$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$portable = $env:XYNC_3D_COMFY_DIR
if (-not $portable) { $portable = Join-Path $root '..\ComfyUI_windows_portable_nvidia\ComfyUI_windows_portable' }
$comfy = Join-Path $portable 'ComfyUI'
if (-not (Test-Path (Join-Path $comfy 'comfy_extras\nodes_triposplat.py'))) {
    throw 'Install ComfyUI Portable with TripoSplat support, or set XYNC_3D_COMFY_DIR to its portable folder.'
}
$nodeDir = Join-Path $comfy 'custom_nodes\ComfyUI-Idol'
if (-not (Test-Path (Join-Path $nodeDir '__init__.py'))) {
    git clone https://github.com/Nynxz/ComfyUI-Idol $nodeDir
    if ($LASTEXITCODE -ne 0) { throw 'ComfyUI-Idol clone failed.' }
    git -C $nodeDir checkout --detach 4d3a4f671028f0e062d9f004cda1a2dd73360d35
    if ($LASTEXITCODE -ne 0) { throw 'ComfyUI-Idol checkout failed.' }
}
$assets = Get-Content (Join-Path $root 'models.json') -Raw | ConvertFrom-Json
foreach ($asset in $assets) {
    $target = Join-Path (Join-Path $comfy 'models') $asset.path
    if (Test-Path -LiteralPath $target) {
        if (-not $asset.acceptExisting -and (Get-FileHash -LiteralPath $target).Hash -ne $asset.sha256) {
            throw "Existing model has a different checksum. Move it out of the model folder and run Install.bat again: $target"
        }
        Write-Host "Using $target"
        continue
    }
    $partial = "$target.partial"
    New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
    $url = "https://huggingface.co/$($asset.repo)/resolve/main/$($asset.path)?download=true"
    curl.exe --fail --location --retry 3 --continue-at - --output $partial $url
    if ($LASTEXITCODE -ne 0) { throw "Download interrupted. Run Install.bat to resume: $($asset.path)" }
    if ((Get-FileHash -LiteralPath $partial).Hash -ne $asset.sha256) {
        throw "Checksum mismatch. Remove $partial and run Install.bat again."
    }
    Move-Item -LiteralPath $partial -Destination $target
}
Push-Location $root
try {
    npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw 'Installing the viewer build dependencies failed.' }
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'The viewer build failed.' }
} finally { Pop-Location }
Write-Host 'IDOL is installed. Open Start Server.bat.' -ForegroundColor Green
