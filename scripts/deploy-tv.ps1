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

# Fast TCP reachability check before launching Docker
$probe = Test-NetConnection -ComputerName $TvIp -Port 26101 -WarningAction SilentlyContinue
if (-not $probe.TcpTestSucceeded) {
    Write-Host "`n[提醒] 目前連不到三星電視 (${TvIp}:26101)。" -ForegroundColor Yellow
    Write-Host "請確認："
    Write-Host "  1. 三星電視已開機（非待機／關閉螢幕狀態）"
    Write-Host "  2. 電視 IP 仍為 ${TvIp}，且與電腦在同一個區域網路"
    Write-Host "  3. 電視上的「開發者模式」仍為開啟狀態，主機 IP 設為這台電腦"
    Write-Host "確認開機後，再執行：.\scripts\deploy-tv.ps1 -TvIp $TvIp"
    exit 4
}

# Auto-read saved certificate password if not explicitly passed
$PwFile = Join-Path $RootDir "certs\.cert_password"
if (-not $CertPassword -and (Test-Path $PwFile)) {
    $CertPassword = (Get-Content $PwFile -Raw).Trim()
}

# Normalize helper script to LF before executing in Linux container
$ShPath = Join-Path $PSScriptRoot "docker-deploy.sh"
$ShContent = [IO.File]::ReadAllText($ShPath) -replace "`r`n", "`n"
[IO.File]::WriteAllText($ShPath, $ShContent, (New-Object Text.UTF8Encoding($false)))

$Output = docker run --rm `
    -e "TV_IP=$TvIp" `
    -e "CERT_PASSWORD=$CertPassword" `
    -v "${RootDir}:/work" `
    $DockerImage bash /work/scripts/docker-deploy.sh deploy 2>&1

$DockerRc = $LASTEXITCODE
$Output | ForEach-Object { Write-Host $_ }

if ($DockerRc -eq 0 -and ($Output -match 'DEPLOY_SUCCESS=1')) {
    Write-Host "`n[成功] WebHomeTV 已安裝並啟動於三星電視 ($TvIp)！" -ForegroundColor Green
    exit 0
} elseif ($Output -match 'CERT_REJECTED=1') {
    Write-Host "`n[需要一次性三星憑證]" -ForegroundColor Yellow
    Write-Host "這台三星電視（Tizen 8.0）的安全驗證只接受綁定電視 DUID 的三星開發者憑證。"
    Write-Host "請將透過 tizen-cert 或 Tizen Studio 產生的 author.p12 與 distributor.p12 放到："
    Write-Host "  $RootDir\certs\"
    Write-Host "接著再執行一次："
    Write-Host "  .\scripts\deploy-tv.ps1 -TvIp $TvIp -CertPassword '你的憑證密碼'"
    exit 3
} else {
    Write-Host "`n[失敗] 部署未完成 (exit $DockerRc)，請查看上方輸出訊息。" -ForegroundColor Red
    exit $DockerRc
}
