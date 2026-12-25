#!/usr/bin/env bash
set -u

MODE="${1:-deploy}"
TV_IP="${TV_IP:-192.168.0.179}"
DEV="${TV_IP}:26101"

export PATH="$PATH:/tizen-studio/tools:/tizen-studio/tools/ide/bin"

echo "--- [1/3] 準備並簽章 .wgt 安裝包 ---"
rm -rf /tmp/build /tmp/out
mkdir -p /tmp/build /tmp/out
cp -r /work/tizen-app/* /tmp/build/

PROFILE="dev"
if [ -f /work/certs/author.p12 ] && [ -f /work/certs/distributor.p12 ]; then
  echo "偵測到自訂三星憑證，使用 SamsungProfile 簽章..."
  PW="${CERT_PASSWORD:-123456}"
  tizen security-profiles remove -n SamsungProfile 2>/dev/null || true
  tizen security-profiles add -n SamsungProfile \
    -a /work/certs/author.p12 -p "$PW" \
    -d /work/certs/distributor.p12 -dp "$PW"
  PROFILE="SamsungProfile"
else
  echo "未找到自訂三星憑證，使用映像檔內建 dev 測試憑證簽章..."
fi

tizen package -t wgt -s "$PROFILE" -o /tmp/out -- /tmp/build
PKG_RC=$?
if [ $PKG_RC -ne 0 ] || ! ls /tmp/out/*.wgt >/dev/null 2>&1; then
  echo "[ERROR] 打包簽章失敗 (exit $PKG_RC)"
  exit 2
fi

cp -f /tmp/out/*.wgt /work/dist/WebHomeTV.wgt
ls -lh /work/dist/WebHomeTV.wgt

if [ "$MODE" = "build" ]; then
  echo "BUILD_SUCCESS=1"
  exit 0
fi

echo "--- [2/3] 連線三星電視 (${DEV}) 並讀取資訊 ---"
sdb start-server || true
sdb connect "$DEV"
sleep 1
sdb devices

if ! sdb devices | grep -q "${DEV}.*device"; then
  echo "[ERROR] 無法連線至三星電視 ${DEV}"
  echo "TV_UNREACHABLE=1"
  exit 4
fi

sdb -s "$DEV" capability 2>&1 || true

echo "--- [3/3] 安裝並啟動 WebHomeTV ---"
TARGET_NAME=$(sdb devices | awk -v d="$DEV" '$1 == d { print $3 }')
if [ -z "$TARGET_NAME" ]; then TARGET_NAME="$DEV"; fi
echo "使用安裝目標名稱: $TARGET_NAME"
INSTALL_LOG=$(tizen install -n WebHomeTV.wgt -t "$TARGET_NAME" -- /work/dist 2>&1)
INSTALL_RC=$?
echo "$INSTALL_LOG"

if [ $INSTALL_RC -ne 0 ] || echo "$INSTALL_LOG" | grep -qiE "install failed|invalid certificate|check certificate error"; then
  echo "INSTALL_RC=$INSTALL_RC"
  echo "--- 嘗試透過 sdb shell 讀取 DUID ---"
  sdb -s "$DEV" shell 0 getduid 2>&1 || true
  if echo "$INSTALL_LOG" | grep -qiE "certificate|118|-12|author|distributor|signature"; then
    echo "CERT_REJECTED=1"
  fi
  exit 3
fi

tizen run -p WhTv902401.WebHomeTV -t "$TARGET_NAME" 2>&1 || true
echo "DEPLOY_SUCCESS=1"
