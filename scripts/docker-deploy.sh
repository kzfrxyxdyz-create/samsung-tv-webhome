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

if [ -f /work/certs/author.p12 ] && [ -f /work/certs/distributor.p12 ]; then
  echo "偵測到自訂三星憑證，使用 SamsungProfile 簽章..."
  PW="${CERT_PASSWORD:-}"
  if [ -z "$PW" ] && [ -f /work/certs/.cert_password ]; then
    PW=$(tr -d '\r\n' < /work/certs/.cert_password)
  fi
  if [ -z "$PW" ]; then
    echo "[ERROR] 未提供憑證密碼（CERT_PASSWORD 或 certs/.cert_password）"
    exit 2
  fi
  mkdir -p /home/developer/tizen-studio-data/profile
  cat > /home/developer/tizen-studio-data/profile/profiles.xml <<EOF
<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<profiles active="SamsungProfile" version="3.1">
<profile name="SamsungProfile">
<profileitem ca="/work/scripts/ca/vd_tizen_dev_author_ca.cer" distributor="0" key="/work/certs/author.p12" password="" rootca=""/>
<profileitem ca="/work/scripts/ca/vd_tizen_dev_public2.crt" distributor="1" key="/work/certs/distributor.p12" password="" rootca=""/>
<profileitem ca="" distributor="2" key="" password="" rootca=""/>
</profile>
</profiles>
EOF
  (sleep 1; printf '%s\n' "$PW"; sleep 0.5; printf 'N\n'; sleep 0.5; printf '%s\n' "$PW"; sleep 0.5; printf 'N\n') \
    | script -qec "tizen package -t wgt -s SamsungProfile -o /tmp/out -- /tmp/build" /dev/null
  PKG_RC=$?
else
  echo "未找到自訂三星憑證，使用映像檔內建 dev 測試憑證簽章..."
  tizen package -t wgt -s dev -o /tmp/out -- /tmp/build
  PKG_RC=$?
fi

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
sdb kill-server >/dev/null 2>&1 || true
echo "DEPLOY_SUCCESS=1"
