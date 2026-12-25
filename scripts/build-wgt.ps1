param(
    [string]$DockerImage = "vitalets/tizen-webos-sdk",
    [string]$CertPassword = ""
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
$AppDir = Join-Path $RootDir "tizen-app"
$DistDir = Join-Path $RootDir "dist"
$CertsDir = Join-Path $RootDir "certs"

if (-not (Test-Path $DistDir)) { New-Item -ItemType Directory -Path $DistDir | Out-Null }

# 1. Always build unsigned .wgt (pure ZIP) as a portable backup artifact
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

$HasSamsungCert = (Test-Path (Join-Path $CertsDir "author.p12")) -and (Test-Path (Join-Path $CertsDir "distributor.p12"))
if ($HasSamsungCert) {
    Write-Host "[INFO] 偵測到 certs/author.p12 與 distributor.p12，將使用你的三星憑證簽章。" -ForegroundColor Cyan
} else {
    Write-Host "[INFO] 未偵測到自訂三星憑證，將使用 Tizen 開發者測試憑證簽章。" -ForegroundColor Cyan
}

$MountRoot = $RootDir -replace '\\', '/'
$BashScript = @'
set -e
rm -rf /tmp/build && mkdir -p /tmp/build
cp -r /work/tizen-app/* /tmp/build/
if [ -f /work/certs/author.p12 ] && [ -f /work/certs/distributor.p12 ]; then
  PW="${CERT_PASSWORD:-123456}"
  tizen security-profiles add -n SamsungProfile \
    -a /work/certs/author.p12 -p "$PW" \
    -d /work/certs/distributor.p12 -dp "$PW" || true
  tizen package -t wgt -s SamsungProfile -o /work/dist -- /tmp/build
else
  tizen certificate -a WebHomeDev -p dev123456 -c TW -s Taiwan -ct Taipei -o WebHomeTV -u Dev -n WebHomeTV -e dev@webhometv.local || true
  tizen security-profiles add -n WebHomeProfile -a /home/developer/tizen-studio-data/keystore/author/WebHomeDev.p12 -p dev123456 || true
  tizen package -t wgt -s WebHomeProfile -o /work/dist -- /tmp/build
fi
ls -lh /work/dist/*.wgt
'@ -replace "`r`n", "`n"

docker run --rm -e "CERT_PASSWORD=$CertPassword" -v "${RootDir}:/work" $DockerImage bash -lc $BashScript
if ($LASTEXITCODE -ne 0) {
    Write-Host "[ERROR] Docker 打包簽章失敗 (exit $LASTEXITCODE)" -ForegroundColor Red
    exit $LASTEXITCODE
}
Write-Host "[OK] 簽章打包完成，請查看 $DistDir" -ForegroundColor Green
