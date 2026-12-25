param(
    [string]$DockerImage = "vitalets/tizen-webos-sdk",
    [string]$CertPassword = ""
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
$AppDir = Join-Path $RootDir "tizen-app"
$DistDir = Join-Path $RootDir "dist"

if (-not (Test-Path $DistDir)) { New-Item -ItemType Directory -Path $DistDir | Out-Null }

# 1. Build portable unsigned .wgt (ZIP)
$UnsignedZip = Join-Path $DistDir "WebHomeTV-unsigned.zip"
$UnsignedWgt = Join-Path $DistDir "WebHomeTV-unsigned.wgt"
if (Test-Path $UnsignedZip) { Remove-Item $UnsignedZip -Force }
if (Test-Path $UnsignedWgt) { Remove-Item $UnsignedWgt -Force }
Compress-Archive -Path (Join-Path $AppDir "*") -DestinationPath $UnsignedZip -CompressionLevel Optimal
Move-Item $UnsignedZip $UnsignedWgt -Force
Write-Host "[OK] 已產生未簽章安裝包: $UnsignedWgt" -ForegroundColor Green

# 2. Check Docker availability
$docker = Get-Command docker -ErrorAction SilentlyContinue
if (-not $docker) {
    Write-Host "[WARN] 找不到 Docker，略過 Tizen 簽章步驟。" -ForegroundColor Yellow
    exit 0
}

# Auto-read saved certificate password if not explicitly passed
$PwFile = Join-Path $RootDir "certs\.cert_password"
if (-not $CertPassword -and (Test-Path $PwFile)) {
    $CertPassword = (Get-Content $PwFile -Raw).Trim()
}

# 3. Sign .wgt via LF-normalized helper script inside Docker
$ShPath = Join-Path $PSScriptRoot "docker-deploy.sh"
$ShContent = [IO.File]::ReadAllText($ShPath) -replace "`r`n", "`n"
[IO.File]::WriteAllText($ShPath, $ShContent, (New-Object Text.UTF8Encoding($false)))

$Out = docker run --rm `
    -e "CERT_PASSWORD=$CertPassword" `
    -v "${RootDir}:/work" `
    $DockerImage bash /work/scripts/docker-deploy.sh build 2>&1
$Rc = $LASTEXITCODE
$Out | ForEach-Object { Write-Host $_ }

if ($Rc -ne 0 -or -not ($Out -match 'BUILD_SUCCESS=1')) {
    Write-Host "[ERROR] Docker 打包簽章失敗 (exit $Rc)" -ForegroundColor Red
    exit 1
}

Write-Host "[OK] 簽章打包完成: $(Join-Path $DistDir 'WebHomeTV.wgt')" -ForegroundColor Green
