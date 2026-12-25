param(
    [string]$TvIp = "192.168.0.179",
    [string]$CertPassword = "",
    [string]$DockerImage = "vitalets/tizen-webos-sdk"
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
$DistDir = Join-Path $RootDir "dist"
if (-not (Test-Path $DistDir)) { New-Item -ItemType Directory -Path $DistDir | Out-Null }

Write-Host "=== WebHomeTV 三星電視一鍵部署 ===" -ForegroundColor Cyan
Write-Host "目標電視: ${TvIp}:26101"
Write-Host "專案資料夾: $RootDir"

$BashScript = @'
set -u
export PATH="$PATH:/opt/tizen-studio/tools:/opt/tizen-studio/tools/ide/bin"

echo "--- [1/5] 檢查工具與連線三星電視 ---"
which sdb tizen || true
sdb start-server || true
sdb connect "${TV_IP}:26101"
sleep 1
sdb devices

DEV="${TV_IP}:26101"
echo "--- [2/5] 讀取電視系統版本與 DUID ---"
sdb -s "$DEV" capability 2>&1 || true

echo "--- [3/5] 準備簽章憑證並打包 .wgt ---"
rm -rf /tmp/build /tmp/out && mkdir -p /tmp/build /tmp/out
cp -r /work/tizen-app/* /tmp/build/

if [ -f /work/certs/author.p12 ] && [ -f /work/certs/distributor.p12 ]; then
  echo "使用 /work/certs/ 的三星憑證簽章..."
  PW="${CERT_PASSWORD:-123456}"
  tizen security-profiles remove -n SamsungProfile 2>/dev/null || true
  tizen security-profiles add -n SamsungProfile \
    -a /work/certs/author.p12 -p "$PW" \
    -d /work/certs/distributor.p12 -dp "$PW"
  tizen package -t wgt -s SamsungProfile -o /tmp/out -- /tmp/build
else
  echo "未找到 /work/certs/author.p12，使用 Tizen 開發者測試憑證簽章..."
  CERT_OUT=$(find / -name "tizen-studio-data" -maxdepth 4 2>/dev/null | head -n 1)
  if [ -z "$CERT_OUT" ]; then CERT_OUT="$HOME/tizen-studio-data"; fi
  tizen certificate -a WebHomeDev -p dev123456 -c TW -s Taiwan -ct Taipei -o WebHomeTV -u Dev -n WebHomeTV -e dev@webhometv.local 2>&1 || true
  AUTHOR_P12=$(find /root /home -name "WebHomeDev.p12" 2>/dev/null | head -n 1)
  echo "AUTHOR_P12=$AUTHOR_P12"
  tizen security-profiles remove -n WebHomeProfile 2>/dev/null || true
  if [ -n "$AUTHOR_P12" ]; then
    tizen security-profiles add -n WebHomeProfile -a "$AUTHOR_P12" -p dev123456 2>&1 || true
  fi
  tizen package -t wgt -s WebHomeProfile -o /tmp/out -- /tmp/build 2>&1 || true
fi

WGT=$(ls -1 /tmp/out/*.wgt 2>/dev/null | head -n 1)
if [ -z "$WGT" ]; then
  echo "[ERROR] 打包失敗，未產生 .wgt"
  exit 2
fi
cp -f "$WGT" /work/dist/WebHomeTV.wgt
echo "已輸出: /work/dist/WebHomeTV.wgt"

echo "--- [4/5] 推送安裝至三星電視 ---"
INSTALL_LOG=$(tizen install -n WebHomeTV.wgt -t "$DEV" -- /work/dist 2>&1)
INSTALL_RC=$?
echo "$INSTALL_LOG"

if [ $INSTALL_RC -ne 0 ] || echo "$INSTALL_LOG" | grep -qiE "failed|error|invalid certificate"; then
  echo "--- [診斷] ---"
  echo "INSTALL_RC=$INSTALL_RC"
  if echo "$INSTALL_LOG" | grep -qiE "certificate|118|-12|author|distributor|signature"; then
    echo "CERT_REJECTED=1"
  fi
  exit 3
fi

echo "--- [5/5] 啟動 WebHomeTV ---"
tizen run -p WhTv902401.WebHomeTV -t "$DEV" 2>&1 || true
echo "DEPLOY_SUCCESS=1"
'@ -replace "`r`n", "`n"

$Output = docker run --rm `
    -e "TV_IP=$TvIp" `
    -e "CERT_PASSWORD=$CertPassword" `
    -v "${RootDir}:/work" `
    $DockerImage bash -lc $BashScript 2>&1

$DockerRc = $LASTEXITCODE
$Output | ForEach-Object { Write-Host $_ }

if ($DockerRc -eq 0 -and ($Output -match 'DEPLOY_SUCCESS=1')) {
    Write-Host "`n[成功] WebHomeTV 已安裝並啟動於三星電視 ($TvIp)！" -ForegroundColor Green
    exit 0
} elseif ($Output -match 'CERT_REJECTED=1') {
    Write-Host "`n[需要一次性三星憑證]" -ForegroundColor Yellow
    Write-Host "這台三星電視（Tizen 8.0）的安全驗證只接受綁定電視 DUID 的三星開發者憑證。"
    Write-Host "請把透過 tizen-cert 或 Tizen Studio 產生的 author.p12 與 distributor.p12 放到："
    Write-Host "  $RootDir\certs\"
    Write-Host "接著再執行一次："
    Write-Host "  .\scripts\deploy-tv.ps1 -TvIp $TvIp -CertPassword '你的憑證密碼'"
    exit 3
} else {
    Write-Host "`n[失敗] 部署未完成 (exit $DockerRc)，請查看上方輸出訊息。" -ForegroundColor Red
    exit $DockerRc
}
