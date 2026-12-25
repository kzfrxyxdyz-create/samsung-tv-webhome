# WebHomeTV Lite — 三星電視單機影音 App（自動測速免 JAR 公開源）

這是一個專為**三星 Tizen 智慧電視**設計的單機影音 App（`.wgt`），搭配 **GitHub Actions 每 6 小時自動測速更新片源**。
**免外接電視盒、免家裡開電腦、零月費、零後端伺服器**。

---

## 一、專案特色

1. **自動化片源體檢（GitHub Actions）**：
   - 每 6 小時自動檢查 20 條常見蘋果 CMS V10 JSON 公開資源站。
   - 實際下載 `.m3u8` 清單驗證可播放性與連線延遲（ms），自動踢掉失效站並依速度排序。
   - 同步產生 `dist/sources.json`（健康線路清單）與 `dist/home.json`（豆瓣熱播＋最新片單海報牆）。
   - 電視 App 每次開啟都會自動向 GitHub 讀取最新清單，**永遠不用重裝 App 或重貼網址**。
2. **10 呎大螢幕現代介面**：
   - 深色劇院風格＋高對比藍色焦點外框，客廳 3 公尺外遙控器操作清楚明瞭。
   - 內建：**首頁海報牆**、**分類片庫**、**多源聚合搜尋（支援遙控器語音輸入）**、**一鍵換線**、**觀看紀錄與斷點續播**、**來源即時測速**。
   - 自動過濾成人／倫理分類與無效片源。
3. **三星硬體播放器（AVPlay）**：
   - 電視上自動啟用三星原生 `webapis.avplay` 硬體解碼（支援 `prepareAsync` 非同步準備與 15 秒卡頓自動提示）。
   - 電腦瀏覽器開啟 `tizen-app/index.html` 也能預覽介面並用 `<video>` 測試。

---

## 二、遙控器操作說明

| 按鍵 | 功能 |
| :--- | :--- |
| 方向鍵（上下左右） | 移動焦點；播放畫面隱藏介面時，左右鍵可快轉／倒退 15 秒 |
| 確定鍵（Enter） | 點選／開啟詳情；輸入框按確定可叫出電視鍵盤與語音輸入 |
| 返回鍵（Back） | 關閉播放器或詳情頁；在首頁連按兩次離開 App |
| 播放／暫停鍵 | 播放中直接暫停／繼續 |
| 快轉／倒退鍵 | 播放中直接快轉／倒退 15 秒 |

---

## 三、資料夾結構

```text
三星電視/
├── .github/workflows/update-sources.yml   # GitHub Actions 每 6 小時自動測速排程
├── scripts/
│   ├── seed-sources.json                  # 候選公開資源站清單
│   ├── update_sources.py                  # 純 Python 自動測速與海報牆產生器
│   ├── build-wgt.ps1                      # 產生 WebHomeTV-unsigned.wgt 與簽章 .wgt
│   └── deploy-tv.ps1                      # Docker 一鍵連線、簽章並安裝至三星電視
├── tizen-app/                             # 三星電視 Web App 原始碼
│   ├── config.xml                         # Tizen 權限與 App 設定
│   ├── icon.png                           # 512x512 圖示
│   ├── index.html                         # 主畫面
│   ├── css/app.css                        # 1920x1080 大螢幕樣式
│   └── js/                                # 設定 / API / 播放器 / 遙控導覽 / 主程式
└── dist/
    ├── sources.json                       # GitHub Actions 自動更新的健康線路
    └── home.json                          # GitHub Actions 自動更新的推薦海報牆
```

---

## 四、部署與更新方式

### 1. 直接部署到三星電視（需先在電視開啟開發者模式）
```powershell
.\scripts\deploy-tv.ps1 -TvIp 192.168.0.179
```

### 2. 若電視（Tizen 8.0）要求綁定 DUID 的三星憑證
將產生的 `author.p12` 與 `distributor.p12` 放進本資料夾底下的 `certs\`（已設定 `.gitignore`，絕不會上傳到 GitHub），再執行：
```powershell
.\scripts\deploy-tv.ps1 -TvIp 192.168.0.179 -CertPassword "你的憑證密碼"
```

### 3. 手動觸發片源更新
- 方式 A：在電視 App 的「**來源狀態**」頁面按「**重新抓取最新清單**」或「**本機即時測速**」。
- 方式 B：在本機執行 `python scripts/update_sources.py`。
- 方式 C：在 GitHub 專案的 **Actions** 頁面手動觸發，或透過 CLI：`gh workflow run update-sources.yml`。
