Sui Invoices — Demo

一個在 Sui 鏈上建立、支付與錨定（anchor）發票的最小可行示範（MVP）。
支援兩條路徑：
	•	模式 A：最小路徑（不經 Seal，加密/金鑰管理略過，直接把原始 bytes 上傳 Walrus）
	•	模式 B：Seal + Walrus（先用 Seal 加密，再把密文上傳 Walrus，最後把 blobId 與發票鏈上狀態關聯）

前端以 React + Vite，鏈上互動使用 @mysten/dapp-kit 與 @mysten/sui。
大型檔案（或 JSON 原文）以 Walrus 儲存；選配 Seal 做閾值加解密與 Key Servers 驗證。

⸻

架構與流程
[使用者輸入欄位] → 組 Canonical JSON → (可選) Seal 加密 → Walrus 上傳
            │                                        │
            └────────────── 在 Sui 上產生 Invoice/更新狀態 ───────────→ Anchor blobId
	•	Canonical JSON：以欄位（external_id, amount_mist, currency, due_date_ms）自動組合，唯讀展示。
	•	Seal（可選）：以 Key Servers（IDs 或 URLs）設定做閾值加密。
	•	Walrus：寫入後取得 blobId；最終在鏈上對應的 Invoice 物件上紀錄 blobId（Anchor）。
	•	On-chain：Registry → Invoice → Accept → Pay（選擇性）→ Anchor（模式 B）。

⸻
功能特色
	•	兩種 Demo 模式（A 最小 / B Seal+Walrus）可即時切換
	•	自動組合 Canonical JSON 並計算 Seal ID（sha256(bytes) → hex）
	•	Walrus 支援：
	•	writeFilesFlow 正式流程（encode → register → upload → certify）
	•	encodeBlob 本地計算 blobId（離線，不依賴鏈上 I/O）
	•	失敗時具備 救援機制：嘗試從交易 digest 的事件或錯誤物件深搜找回 blobId
	•	前端內建 RPC 健檢 與 重試（對 Failed to fetch / 版本不相容等暫時性錯誤退避重試）
	•	UI 內顯示/複製 SEAL_ID、blobId，一鍵前往 Walrus Explorer

⸻
需求
	•	Node.js 18+
	•	一個支援 Sui 的錢包（建議 Sui Wallet 或相容錢包）
	•	Sui 測試網（預設 sui:testnet）
	•	（選用）Seal Key Servers：以 IDs 或 URLs 提供

⸻
安裝與執行
    # 專案根目錄
    npm install
    npm run dev
    # Vite 預設 http://localhost:5173

⸻

環境變數

請於 frontend/.env（或 .env.local）設定以下環境變數。這些變數皆有預設值，可視需求覆蓋：


VITE_PACKAGE_ID                # Move 套件 invoices 所在 package id，預設見程式常數
VITE_SEAL_PACKAGE_ID           # Seal 套件 package id，預設同上
VITE_KEY_SERVER_IDS            # 逗號分隔的 Key Server 物件 ID，例如 0xabc...,0xdef...（已提供預設三筆）
VITE_KEY_SERVER_URLS           # 逗號分隔的 Key Server URL，例如 https://server1,https://server2（與 IDs 擇一）
VITE_CHAIN=sui:testnet         # 鏈 ID，預設 sui:testnet
VITE_COIN_TYPE=0x2::sui::SUI   # 幣種，預設 0x2::sui::SUI
VITE_DISABLE_SEAL=false        # 停用 Seal（true ⇒ 只用 Walrus），預設 false
VITE_WALRUS_EXCHANGE_ID        # Walrus exchange 物件 ID，若未設，使用測試網預設
VITE_WALRUS_EPOCHS=1           # Walrus 保留 epoch 數（正整數），預設 1


注意：若同時提供 VITE_KEY_SERVER_URLS，預設不再去鏈上查 Key Servers，並關閉 URLs 的驗證（verifyKeyServers=false）。

⸻

介面說明與操作步驟
	1.	連接錢包：點選 Connect，確保畫面出現 Connected: 0x...
	2.	選擇模式：
	    A：不經 Seal，直接上傳原始 bytes 至 Walrus
	    B：Seal + Walrus（建議路徑）
	3.	輸入欄位：external_id, amount_mist, currency, due_date_ms
	    下方可展開 Canonical JSON（唯讀） 檢視
	4.	模式 B：Seal + Walrus：
	    按 Seal + Walrus → 成功後會看到 SEAL_ID 與 blobId
	    blobId 可一鍵複製或打開 Walrus Explorer
	5.	On-chain 操作：
	    New Registry → 建立發票註冊表，畫面會顯示 REGISTRY_ID
	    Create Invoice → 從 Registry 建立一張發票（INVOICE_ID）
	    Set Seal Meta（模式 B）→ 把 Seal metadata（seal pkg / seal id / key servers）寫入該發票
	    Accept → 模擬收件方接受該發票
	    Pay → 以 amount_mist 從 gas coin 拆出金額支付（會產生收據物件）
	    Anchor（模式 B）→ 將 blobId 錨定到發票（鏈上關聯 Walrus blob）

UI 右側 Log 會輸出每一步的交易 digest、內部流程與診斷資訊。

⸻

常見錯誤與排除
	•	TypeError: Failed to fetch
	    • 多為 RPC 暫時性問題或網路波動。前端會自動健檢並重試；若持續發生，請更換/檢查 RPC。

	•	Walrus：The number NaN cannot be converted to a BigInt
	    • VITE_WALRUS_EPOCHS 請設為正整數（例如 1）；避免空字串或非數字。

	•	VITE_WALRUS_EXCHANGE_ID 未設定（Console 警告）
	    • 未設定時會採用測試網預設的 exchange；若你有自己的 exchange 物件，建議明確填入。

	•	Seal 連不上 127.0.0.1:9000 / localhost:9000
	    • 表示正在嘗試本機 Key Server。請改用：
	        • 鏈上 Key Server IDs（VITE_KEY_SERVER_IDS），或
	        • 公用 Key Server URLs（VITE_KEY_SERVER_URLS），或
	        • 臨時 VITE_DISABLE_SEAL=true 改走模式 A。

	•	WASM 相關錯誤（__wbindgen_placeholder__ 或雙重初始化）
	    • 已改為讓 WalrusClient 以 wasmUrl 自行載入對應 WASM，避免重複初始化；請確保前端能存取該 URL。

	•	交易版本錯誤 / not available for consumption / current version
	    • 屬暫時性節點不同步或版本差異，前端會退避重試；如仍失敗，改用其他 RPC 或稍後再試。

⸻

開發備忘
	•	前端透過 useSignAndExecuteTransaction() 進行簽名與送出，並針對暫時性錯誤（網路/版本差異）實作 重試。
	•	Walrus SDK 版本眾多，回傳形狀可能不一致；程式內對 blobId 做了深搜與多種 fallback。
	•	Anchor 前需先有 blobId；Set Seal Meta 需先完成 Seal 流程（模式 B）。

⸻

Roadmap（未來可開發）
	•	加入發票查詢頁（依 external_id/INVOICE_ID 搜尋）
	•	顯示與核對 Walrus certification 狀態
	•	上傳 PDF 檔並抽取欄位 → 自動組合 Canonical JSON
	•	接入更嚴謹的 Key Server 健檢與多重簽章策略
	•	E2E 測試/Playwright 自動化腳本

⸻

授權

MIT（或依實際需求調整）

⸻

參考
	•	Sui / @mysten/dapp-kit / @mysten/sui
	•	Seal（Key Servers / threshold encryption）
	•	Walrus（blob storage、encode/register/upload/certify 流程）

⸻
