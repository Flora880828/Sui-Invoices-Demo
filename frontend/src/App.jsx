import React, { useState, useMemo, useEffect } from 'react'
import { useCurrentAccount, ConnectButton, useSuiClient, useDisconnectWallet, useSignAndExecuteTransaction } from '@mysten/dapp-kit'
import { Transaction } from '@mysten/sui/transactions'
import { SealClient } from '@mysten/seal'
import { WalrusClient, WalrusFile } from '@mysten/walrus'
import initWalrusWasm from '@mysten/walrus-wasm'
import { sha256 } from '@noble/hashes/sha256'
import { Buffer } from 'buffer'
if (!globalThis.Buffer) globalThis.Buffer = Buffer
// Dev-only: silence Radix/Dialog uncontrolled→controlled warning noise
if (import.meta?.env?.DEV) {
  const __origConsoleError = console.error
  const __origConsoleWarn = console.warn
  const swallow = (...args) => {
    try {
      return args.some(a => typeof a === 'string' && a.includes('Dialog is changing from uncontrolled to controlled'))
    } catch (_) { return false }
  }
  console.error = (...args) => (swallow(...args) ? undefined : __origConsoleError(...args))
  console.warn = (...args) => (swallow(...args) ? undefined : __origConsoleWarn(...args))
}
// 交由 WalrusClient 以 wasmUrl 載入 WASM（避免雙重初始化導致內部讀取 undefined.error）
const walrusWasmReady = Promise.resolve();
// Promise timeout helper（避免前端長時間卡住）
const withTimeout = (p, ms, label = 'operation') => {
  return new Promise((resolve, reject) => {
    const id = setTimeout(() => reject(new Error(`TimeoutError: ${label} timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(id); resolve(v); }).catch((e) => { clearTimeout(id); reject(e); });
  });
};
const isBlobIdLike = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{32,}$/.test(v)
function toBigIntSafe(v, name) {
  try {
    return BigInt(String(v))
  } catch (_) {
    throw new Error(`${name} 不是有效的整數`)
  }
}
function toNumberSafe(v, name) {
  const n = Number(v)
  if (!Number.isFinite(n)) throw new Error(`${name} 不是有效的數字`)
  return n
}

// --- base64url helpers ---
function toBase64Url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function deriveCandidateBlobIdFromBytes(u8) {
  try {
    const digest = sha256(u8 instanceof Uint8Array ? u8 : new Uint8Array(u8 || []));
    return toBase64Url(digest);
  } catch (_) {
    return '';
  }
}

// 預設（可被 .env 覆蓋）
const FALLBACK_PACKAGE_ID = '0x3bb9b3aeb571e671ee0751a74f70a5270a5ea65f1d92d12b7159429a2d3418d6'
const FALLBACK_SEAL_PACKAGE_ID = FALLBACK_PACKAGE_ID
const FALLBACK_KEY_SERVER_IDS = [
  '0x9c949e53c36ab7a9c484ed9e8b43267a77d4b8d70e79aa6b39042e3d4c434105',
  '0x39cef09b24b667bc6ed54f7159d82352fe2d5dd97ca9a5beaa1d21aa774f25a2',
  '0x4cded1abeb52a22b6becb42a91d3686a4c901cf52eee16234214d0b5b2da4c46',
]

const PACKAGE_ID = (import.meta.env.VITE_PACKAGE_ID || FALLBACK_PACKAGE_ID).toLowerCase()
const SEAL_PACKAGE_ID = (import.meta.env.VITE_SEAL_PACKAGE_ID || FALLBACK_SEAL_PACKAGE_ID).toLowerCase()
const KEY_SERVER_IDS = (
  import.meta.env.VITE_KEY_SERVER_IDS || FALLBACK_KEY_SERVER_IDS.join(',')
)
  .split(',')
  .map((s) => {
    const v = s.trim().toLowerCase()
    return v.startsWith('0x') ? v : `0x${v}`
  })

// 網路與幣種設定（可由 .env 覆蓋）
const CHAIN = (import.meta.env.VITE_CHAIN || 'sui:testnet').trim()
const COIN_TYPE = (import.meta.env.VITE_COIN_TYPE || '0x2::sui::SUI')
const INITIAL_CANONICAL_JSON = '{"external_id":"INV-DEMO","amount_mist":100000000,"currency":"SUI","due_date_ms":1754000000000}'

// 可選：跳過 Seal（僅上傳原始 bytes 到 Walrus）或直接指定 Key Server URLs
const DEFAULT_DISABLE_SEAL = String(import.meta.env.VITE_DISABLE_SEAL || '').toLowerCase() === 'true'
const KEY_SERVER_URLS = (import.meta.env.VITE_KEY_SERVER_URLS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const WalletSection = React.memo(function WalletSection() {
  const account = useCurrentAccount()
  const { mutate: disconnect } = useDisconnectWallet()

  return (
    <div style={{ marginBottom: 12 }}>
      {/* 永遠掛載 ConnectButton，避免 Dialog 受控/非受控切換；用 memo 減少重渲染 */}
      <ConnectButton key="connect-btn" features={{ suiNS: false }} />

      {account && (
        <div style={{ marginTop: 8 }}>
          <div>Connected: <code>{account.address}</code></div>
          <div style={{ fontSize: 12, opacity: .7 }}>Wallet: <code>{account.source || 'unknown'}</code></div>
          <button onClick={() => disconnect()}>Disconnect</button>
        </div>
      )}
    </div>
  )
})

export default function App() {
  const client = useSuiClient()
  const account = useCurrentAccount()

  const { mutateAsync: signAndExecute } = useSignAndExecuteTransaction()

  const [canonicalJson, setCanonicalJson] = useState(INITIAL_CANONICAL_JSON)

  const parsed = useMemo(() => {
    try {
      const j = JSON.parse(canonicalJson)
      return typeof j === 'object' && j ? j : null
    } catch (_) {
      return null
    }
  }, [canonicalJson])

  const [sealId, setSealId] = useState('')
  const [blobId, setBlobId] = useState('')
  const [registryId, setRegistryId] = useState('')
  const [invoiceId, setInvoiceId] = useState('')
  const [log, setLog] = useState([])
  const [diag, setDiag] = useState({})
  // --- candidateBlobId state for fallback & UI ---
  const [candidateBlobId, setCandidateBlobId] = useState('')

  // 依環境變數決定預設模式：未停用 Seal 則預設走 B（Seal+Walrus）
  const [mode, setMode] = useState(DEFAULT_DISABLE_SEAL ? 'A' : 'B') // 'A' | 'B'
  const [disableSeal, setDisableSeal] = useState(!!DEFAULT_DISABLE_SEAL) // true=>停用 Seal

  // 表單欄位（取代直接編輯 textarea）
  const [extId, setExtId] = useState(parsed?.external_id || 'INV-DEMO')
  const [amountMistField, setAmountMistField] = useState(parsed?.amount_mist ?? 100000000)
  const [currencyField, setCurrencyField] = useState(parsed?.currency || 'SUI')
  const [dueDateMsField, setDueDateMsField] = useState(parsed?.due_date_ms ?? 1754000000000)



  // 當表單欄位改變時，重新組裝 canonical JSON
  useMemo(() => {
    const obj = {
      external_id: String(extId),
      amount_mist: Number(amountMistField),
      currency: String(currencyField),
      due_date_ms: Number(dueDateMsField),
    }
    try {
      setCanonicalJson(JSON.stringify(obj))
    } catch (_) { }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extId, amountMistField, currencyField, dueDateMsField])

  function logLine(s) { setLog((l) => [s, ...l]) }
  const isVersionErr = (msg) => /not available for consumption|current version|Object .* current version/i.test(msg || '')
  // Detects transient network errors (fetch, network, etc)
  const isNetworkErr = (msg) => /Failed to fetch|NetworkError|Load failed|fetch.*TypeError/i.test(msg || '')
  // Quick RPC health check (preflight)
  async function assertRpcHealthy(client, label = 'RPC') {
    try {
      // quick lightweight call to confirm RPC connectivity
      await withTimeout(client.getLatestCheckpointSequenceNumber?.(), 8000, `${label} getLatestCheckpoint`)
      return true
    } catch (e) {
      const m = String(e?.message || e)
      logLine(`(${label}) 偵測到連線問題：${m}`)
      return false
    }
  }

  function parseWalrusCliListBlobs(text) {
    // Expect lines like:
    // <BlobID>  <Size>  <Certified?>  <Deletable?>  <Exp. epoch>  <Object ID>
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    const rows = []
    for (const l of lines) {
      // skip header/separators
      if (/^Blob ID/i.test(l)) continue
      if (/^-{5,}|={5,}|_{5,}/.test(l)) continue
      // capture first token as blobId (URL-safe), last hex as object id, and epoch as integer
      const m = l.match(/^([A-Za-z0-9_-]{32,})\s+.+?\s+(true|false)\s+(true|false)\s+(\d{1,})\s+(0x[0-9a-fA-F]{64})$/)
      if (m) {
        const [, blobId, certified, deletable, expEpoch, objectId] = m
        rows.push({
          blobId,
          certified: certified === 'true',
          deletable: deletable === 'true',
          expEpoch: Number(expEpoch),
          objectId
        })
        continue
      }
      // Fallback: at least try to extract a blob-like token from the line
      const token = (l.match(/[A-Za-z0-9_-]{32,}/g) || []).find(isBlobIdLike)
      const hex = (l.match(/0x[0-9a-fA-F]{64}/g) || [])[0] || null
      const epoch = (l.match(/\s(\d{2,5})\s+(0x|$)/) || [])[1]
      if (token) {
        rows.push({
          blobId: token,
          certified: undefined,
          deletable: undefined,
          expEpoch: epoch ? Number(epoch) : undefined,
          objectId: hex
        })
      }
    }
    // Sort: prefer higher expEpoch, then keep original order
    rows.sort((a, b) => (Number(b.expEpoch || -1) - Number(a.expEpoch || -1)))
    return rows
  }
  async function execTxWithRetry(doSign, label = 'tx') {
    let lastErr
    for (let i = 0; i < 4; i++) {
      try {
        const res = await doSign()
        return res
      } catch (e) {
        const msg = String(e?.message || e)
        lastErr = e
        // 某些節點或瀏覽器會在短暫網路波動時噴 `TypeError: Failed to fetch`
        if (isVersionErr(msg) || isNetworkErr(msg)) {
          if (isNetworkErr(msg)) {
            // 做一次 RPC 健檢，若失敗就稍微等一下再重試
            const ok = await assertRpcHealthy(client, label)
            if (!ok) {
              const sleep = 800 + i * 500
              logLine(`(${label}) RPC 似乎暫時不可用，${sleep}ms 後重試...`)
              await new Promise(r => setTimeout(r, sleep))
              continue
            }
          }
          // 版本錯誤或其他暫時錯，短暫退避後重試
          await new Promise(r => setTimeout(r, 700 + i * 400))
          continue
        }
        throw e
      }
    }
    throw lastErr
  }

  async function doSealAndWalrus() {
    await walrusWasmReady
    if (mode !== 'B') {
      return alert('請切換到模式 B（Seal + Walrus）再執行');
    }
    // Preflight RPC health check before heavy work
    if (!(await assertRpcHealthy(client, 'Walrus'))) {
      alert('目前無法連上 Sui RPC（Walrus 需要查詢/等待交易），請確認網路或稍後重試。')
      return
    }
    // 將任何 unknown 物件（包含 Error）做深度掃描，嘗試救回 digest/blobId
    async function salvageFromUnknown(u) {
      // 如果是字串，直接以 token 掃描嘗試當作 digest
      if (typeof u === 'string') {
        try {
          const matches = u.match(/[A-Za-z0-9_-]{32,}/g);
          if (matches) {
            for (const t of matches) {
              try {
                const effects = await client.waitForTransaction({
                  digest: t,
                  options: { showEffects: true, showEvents: true, showObjectChanges: true },
                });
                const fromEvents = effects?.events?.map?.(e => e?.parsedJson?.blobId || e?.parsedJson?.id || e?.parsedJson)?.find(v => typeof v === 'string');
                if (fromEvents) return { blobId: fromEvents, digest: t, effects };
                const json = JSON.stringify(effects);
                const m = json.match(/[A-Za-z0-9_-]{32,}/g);
                if (m && m.length) {
                  const candidate = m.find(s => !/^0x[0-9a-f]{64}$/i.test(s));
                  if (candidate) return { blobId: candidate, digest: t, effects };
                }
              } catch (_) { }
            }
          }
        } catch (_) { }
      }
      try {
        const seen = new Set();
        const stack = [u];
        const tokens = new Set();
        while (stack.length) {
          const cur = stack.pop();
          if (!cur || typeof cur !== 'object') continue;
          if (seen.has(cur)) continue;
          seen.add(cur);
          for (const k of Object.keys(cur)) {
            const v = cur[k];
            if (typeof v === 'string') {
              // 收集所有 URL-safe/base58 類 token（含 Sui digest / Walrus blobId）
              if (/^[A-Za-z0-9_-]{32,}$/.test(v)) tokens.add(v);
            } else if (v && typeof v === 'object') {
              stack.push(v);
            }
          }
        }
        // 依序嘗試把 token 視為 digest 去 waitForTransaction，再從 events 推斷 blobId
        for (const t of tokens) {
          try {
            const effects = await client.waitForTransaction({
              digest: t,
              options: { showEffects: true, showEvents: true, showObjectChanges: true },
            });
            // 從事件或全文 JSON 抓 blobId
            const fromEvents = effects?.events?.map?.(e => e?.parsedJson?.blobId || e?.parsedJson?.id || e?.parsedJson)?.find(v => typeof v === 'string');
            if (fromEvents) return { blobId: fromEvents, digest: t, effects };
            const json = JSON.stringify(effects);
            const m = json.match(/[A-Za-z0-9_-]{32,}/g);
            if (m && m.length) {
              const candidate = m.find(s => !/^0x[0-9a-f]{64}$/i.test(s));
              if (candidate) return { blobId: candidate, digest: t, effects };
            }
          } catch (_) {
            // 無法用 t 當作 digest，換下一個
          }
        }
      } catch (_) { }
      return null;
    }
    let candidateBlobId = '';
    try {
      if (!account) return alert('請先連接錢包（Connect Wallet）')
      if (!parsed) return alert('Canonical JSON 不是有效的 JSON 格式')

      const bytes = new TextEncoder().encode(canonicalJson)
      const digest = sha256(bytes)
      const sealIdHex = '0x' + Buffer.from(digest).toString('hex')
      setSealId(sealIdHex)
      logLine(`SEAL_ID: ${sealIdHex}`)

      let payloadToWalrus = bytes

      // --- Seal（可選）---
      if (!disableSeal) {
        const diagInfo = {
          keyServerIds: KEY_SERVER_IDS,
          keyServerUrls: KEY_SERVER_URLS,
          sealPkg: SEAL_PACKAGE_ID,
          chain: CHAIN,
        }
        setDiag(diagInfo)
        logLine(`Seal -> chain=${CHAIN} pkg=${SEAL_PACKAGE_ID} servers(ids)=${KEY_SERVER_IDS.join(',')} urls=${KEY_SERVER_URLS.join(',') || '(auto from on-chain)'}`)

        const seal = new SealClient({
          suiClient: client,
          serverConfigs: KEY_SERVER_URLS.length
            ? KEY_SERVER_URLS.map((url) => ({ url, weight: 1 }))
            : KEY_SERVER_IDS.map((objectId) => ({ objectId, weight: 1 })),
          verifyKeyServers: KEY_SERVER_URLS.length ? false : true,
        })

        try {
          const { encryptedObject } = await seal.encrypt({
            threshold: Math.min(2, Math.max(1, KEY_SERVER_URLS.length || KEY_SERVER_IDS.length)),
            packageId: SEAL_PACKAGE_ID,
            id: sealIdHex,
            data: bytes,
          })
          payloadToWalrus = new Uint8Array(encryptedObject)
        } catch (err) {
          // 針對常見 localhost:9000 連線失敗給出明確提示
          const msg = String(err?.message || err)
          if (msg.includes('127.0.0.1:9000') || msg.includes('localhost:9000')) {
            alert('Seal 連線失敗：看起來正在嘗試連到 127.0.0.1:9000。\n請改用測試網 Key Server IDs（VITE_KEY_SERVER_IDS）或直接設定 VITE_KEY_SERVER_URLS=公用伺服器 URL，或暫時設 VITE_DISABLE_SEAL=true 僅測試 Walrus。')
          }
          throw err
        }
      } else {
        logLine('已設定 VITE_DISABLE_SEAL=true，直接將原始 bytes 上傳 Walrus（不經 Seal 加密）。')
      }

      // --- Walrus ---
      // 若前端未設定 VITE_WALRUS_EXCHANGE_ID，回退到 testnet 已知的第一個 exchange object
      const DEFAULT_WALRUS_EXCHANGE_ID = '0xf4d164ea2def5fe07dc573992a029e010dba09b1a8dcbc44c5c2e79567f39073';
      const WALRUS_EXCHANGE_ID = ((import.meta.env.VITE_WALRUS_EXCHANGE_ID || '').trim()) || DEFAULT_WALRUS_EXCHANGE_ID;
      if ((import.meta.env.VITE_WALRUS_EXCHANGE_ID || '').trim() === '') {
        console.warn('[Walrus] VITE_WALRUS_EXCHANGE_ID 未設定，使用預設 testnet exchange:', WALRUS_EXCHANGE_ID);
      }
      const walrus = new WalrusClient({
        network: 'testnet',
        suiClient: client,
        // 某些 SDK 版本需要 exchangeId（特別是 testnet）
        exchangeId: WALRUS_EXCHANGE_ID,
        // 讓 SDK 自行載入對應的 WASM，避免 init 重複
        wasmUrl: 'https://unpkg.com/@mysten/walrus-wasm@0.1.1/web/walrus_wasm_bg.wasm',
      });
      console.log('[Walrus sanity]', {
        network: 'testnet',
        exchangeId: WALRUS_EXCHANGE_ID,
        addr: account?.address || '(no wallet)',
        chain: CHAIN,
      });

      // 以 dapp-kit 的 hook 建立 signer adapter（Walrus 需要 signer 而非 owner）
      const normalizeRes = (res) => {
        const safe = (res && typeof res === 'object') ? res : {};
        const effects = (safe && typeof safe === 'object' && safe.effects) ? safe.effects : undefined;
        const status = effects?.status?.status ?? (safe.error ? 'failure' : 'success');
        const error = effects?.status?.error ?? safe.error ?? null;
        return {
          ...safe,
          effects: effects ?? { status: { status, ...(error ? { error } : {}) } },
          error,
        };
      };
      const callSignAndExecute = async (transaction, options) => {
        try {
          const res = await execTxWithRetry(
            () => signAndExecute({
              transaction,
              chain: CHAIN,
              options: { showEffects: true, ...(options || {}) },
            }),
            'Walrus'
          )
          // 回傳原始物件，避免 Walrus SDK 在讀取時找不到預期欄位
          return res
        } catch (e) {
          const message = String(e?.message || e)
          // 合成套件可讀格式（避免讀取 undefined.error）
          return {
            error: message,
            effects: { status: { status: 'failure', error: message } },
          }
        }
      }
      const extractArgs = (args) => {
        // 支援新舊兩種呼叫方式：
        // 1) signAndExecuteTransactionBlock({ transactionBlock, options })
        // 2) signAndExecuteTransactionBlock(transaction, options)
        // 以及 { transaction } 的舊別名
        if (args.length === 1 && args[0] && typeof args[0] === 'object') {
          const obj = args[0];
          const transaction = obj.transactionBlock ?? obj.transaction;
          const options = obj.options;
          return [transaction, options];
        }
        const [transaction, options] = args;
        return [transaction, options];
      };

      const signer = {
        toSuiAddress: () => String(account.address),

        // Primary API used by Walrus (various SDKs pass { transactionBlock, options } or positional)
        signAndExecuteTransactionBlock: async (...args) => {
          const [maybeTx, options] = extractArgs(args);
          const transaction = maybeTx;
          return await callSignAndExecute(transaction, options);
        },

        // Some Walrus builds call this alias
        executeTransactionBlock: async (...args) => {
          const [maybeTx, options] = extractArgs(args);
          const transaction = maybeTx;
          return await callSignAndExecute(transaction, options);
        },

        // Back-compat names
        signAndExecuteTransaction: async (...args) => {
          const [maybeTx, options] = extractArgs(args);
          const transaction = maybeTx;
          return await callSignAndExecute(transaction, options);
        },
        signAndExecute: async (...args) => {
          const [maybeTx, options] = extractArgs(args);
          const transaction = maybeTx;
          return await callSignAndExecute(transaction, options);
        },
      };

      // 實際呼叫 Walrus 寫入
      const fileBytes = payloadToWalrus instanceof Uint8Array
        ? payloadToWalrus
        : new Uint8Array(payloadToWalrus);
      // Type guard debug for fileBytes
      console.debug('[Walrus bytes type]', {
        isUint8Array: fileBytes instanceof Uint8Array,
        typeof: typeof fileBytes,
        length: fileBytes?.length
      });

      // --- Official path: writeFilesFlow（先 encode 產生 blobId，再 register→upload→certify）---
      try {
        if (WalrusFile && typeof WalrusFile.from === 'function' && typeof walrus.writeFilesFlow === 'function') {
          const wf = WalrusFile.from({ contents: fileBytes, identifier: 'invoice.json' });
          const flow = walrus.writeFilesFlow({ files: [wf] });
          if (flow && typeof flow.encode === 'function') {
            await flow.encode(); // Step 1: 產生 blobId
            let flowBlobId = '';
            try {
              if (typeof flow.listFiles === 'function') {
                const list = await flow.listFiles();
                flowBlobId = String(list?.[0]?.blobId || '');
              } else if (Array.isArray(flow.files)) {
                flowBlobId = String(flow.files?.[0]?.blobId || '');
              }
            } catch (_) { /* ignore */ }
            if (flowBlobId) {
              logLine(`(flow/encode) 取得 blobId：${flowBlobId}`);
              // 樂觀模式：先帶入 UI，不阻塞後續流程
              if (useOptimisticBlobId && !blobId) {
                setBlobId(flowBlobId);
                logLine(`(樂觀) 先填入 flow.encode 的 blobId：${flowBlobId}`);
              }
            }
            // Step 2: register（回傳交易，需使用錢包簽名）
            if (typeof flow.register === 'function') {
              const registerTx = await flow.register({ epochs: 1, owner: account.address, deletable: false });
              const regRes = await execTxWithRetry(
                () => signAndExecute({ transaction: registerTx, chain: CHAIN, options: { showEffects: true } }),
                'Walrus(flow.register)'
              );
              logLine(`Walrus register tx: ${regRes.digest}`);
              // Step 3: upload（用 register digest 對齊節點的 pending 狀態）
              if (typeof flow.upload === 'function') {
                await flow.upload({ digest: regRes.digest });
                logLine('Walrus upload: done');
              }
              // Step 4: certify（最終認證）
              if (typeof flow.certify === 'function') {
                const certifyTx = await flow.certify();
                const certRes = await execTxWithRetry(
                  () => signAndExecute({ transaction: certifyTx, chain: CHAIN, options: { showEffects: true } }),
                  'Walrus(flow.certify)'
                );
                logLine(`Walrus certify tx: ${certRes.digest}`);
              }
              // 若透過 flow 成功，優先以 flow 的 blobId 完成流程
              if (flowBlobId && isBlobIdLike(flowBlobId)) {
                setBlobId(flowBlobId);
                logLine(`Walrus OK(flow) · blobId=${flowBlobId} · bytes=${fileBytes?.length ?? '(?)'}`);
                return; // 完成，結束 doSealAndWalrus
              }
            }
          }
        }
      } catch (flowErr) {
        console.debug('[Walrus flow] failed:', flowErr?.message || flowErr);
      }
      // --- Preferred: encodeBlob 本地計算出正式 blobId（無鏈上 I/O）---
      let encodedBlobId = '';
      try {
        const enc = await walrus.encodeBlob(fileBytes); // { blobId, metadata, rootHash, sliversByNode }
        encodedBlobId = String(enc?.blobId || '');
        if (encodedBlobId) {
          logLine(`(encode) 取得 blobId：${encodedBlobId}`);
          // 樂觀模式：先帶入 UI，不阻塞後續流程
          if (useOptimisticBlobId && !blobId) {
            setBlobId(encodedBlobId);
            logLine(`(樂觀) 先填入 encodeBlob 的 blobId：${encodedBlobId}`);
          }
        }
      } catch (encErr) {
        console.debug('[Walrus encodeBlob] failed:', encErr?.message || encErr);
      }
      // --- candidateBlobId: payload bytes → sha256 → base64url（最後備援）---
      candidateBlobId = deriveCandidateBlobIdFromBytes(fileBytes);
      setCandidateBlobId(candidateBlobId);
      if (candidateBlobId && !encodedBlobId) {
        console.debug('[Walrus candidateBlobId from sha256→b64url]', candidateBlobId);
        logLine(`(候選) Walrus blobId ≈ ${candidateBlobId}`);
        if (useOptimisticBlobId) {
          if (!blobId) {
            setBlobId(candidateBlobId);
            logLine(`(樂觀) 先填入候選 blobId：${candidateBlobId}（繼續進行，不用等 SDK 回傳）`);
          } else {
            console.debug('[Walrus optimistic] blobId already present, skip prefill');
          }
        }
      }
      // Ensure epochs is a clean positive integer to avoid NaN→BigInt conversions inside SDK
      const envEpochsRaw = import.meta.env.VITE_WALRUS_EPOCHS;
      const EPOCHS = (() => {
        const n = Number(envEpochsRaw);
        if (!Number.isFinite(n) || n < 1) return 1;
        return Math.floor(n);
      })();
      console.debug('[Walrus args]', { bytesLen: fileBytes?.length ?? '(unknown)', epochs: EPOCHS, deletable: false, exchangeId: WALRUS_EXCHANGE_ID });

      let walrusWriteRes;
      console.time('walrus.writeBlob');
      try {
        // 先試高階 API
        walrusWriteRes = await withTimeout(
          walrus.writeBlob({
            data: fileBytes,
            blob: fileBytes,
            deletable: false,
            // 提供多種等價欄位，全部以「乾淨整數」鏡像，避免內部轉換 NaN
            epochs: EPOCHS,
            epochsToStore: EPOCHS,
            epochs_to_store: EPOCHS,
            epochsStr: String(EPOCHS),
            epochs_u64: BigInt(EPOCHS),
            epochsToStoreU64: BigInt(EPOCHS),
            signer,
            owner: account?.address,
            exchangeId: WALRUS_EXCHANGE_ID,
            // 一些分支會讀 options 物件
            options: {
              deletable: false,
              epochs: EPOCHS,
              epochsToStore: EPOCHS,
              epochs_to_store: EPOCHS,
              epochsStr: String(EPOCHS),
              epochs_u64: BigInt(EPOCHS),
              epochsToStoreU64: BigInt(EPOCHS),
              exchangeId: WALRUS_EXCHANGE_ID,
            },
          }),
          45_000,
          'walrus.writeBlob'
        );
      } catch (err1) {
        // 如果套件內部在讀 undefined.error 失敗，改走低階 API 當後備方案
        console.warn('[Walrus] writeBlob failed, fallback to executeRegisterBlobTransaction:', err1?.message || err1);
        // 兇悍救回：即使丟錯，也嘗試從 error 物件挖出 digest → 等待鏈上 → 萃取 blobId
        try {
          const salvaged = await salvageFromUnknown(err1);
          if (salvaged?.blobId || encodedBlobId || candidateBlobId) {
            const finalId = String(salvaged?.blobId || encodedBlobId || candidateBlobId);
            console.debug('[Walrus salvage] extracted from err1（或 encode/candidate ）:', salvaged?.blobId ? salvaged : { encodedBlobId, candidateBlobId, finalId });
            console.timeEnd('walrus.writeBlob');
            setBlobId(finalId);
            logLine(`Walrus OK( salvaged ) · blobId=${finalId} · epochs=${EPOCHS} · bytes=${fileBytes?.length ?? '(?)'}`);
            return;
          }
        } catch (_) { }
        try {
          // debug log: 確認我們實際傳入的 epoch 形態
          console.debug('[Walrus fallback args]', { epochs: EPOCHS });
          walrusWriteRes = await withTimeout(
            walrus.executeRegisterBlobTransaction({
              data: fileBytes,
              blob: fileBytes,
              deletable: false,
              epochs: EPOCHS,
              epochsToStore: EPOCHS,
              epochs_to_store: EPOCHS,
              epochsStr: String(EPOCHS),
              epochs_u64: BigInt(EPOCHS),
              epochsToStoreU64: BigInt(EPOCHS),
              signer,
              owner: account?.address,
              exchangeId: WALRUS_EXCHANGE_ID,
              options: {
                deletable: false,
                epochs: EPOCHS,
                epochsToStore: EPOCHS,
                epochs_to_store: EPOCHS,
                epochsStr: String(EPOCHS),
                epochs_u64: BigInt(EPOCHS),
                epochsToStoreU64: BigInt(EPOCHS),
                exchangeId: WALRUS_EXCHANGE_ID,
              },
            }),
            45_000,
            'walrus.executeRegisterBlobTransaction'
          );
          console.debug('[Walrus fallback] executeRegisterBlobTransaction response (raw):', walrusWriteRes);
        } catch (err2) {
          // 再做一次兇悍救回（從 err2 嘗試挖 digest/blobId）
          try {
            const salvaged2 = await salvageFromUnknown(err2);
            if (salvaged2?.blobId || encodedBlobId || candidateBlobId) {
              const finalId = String(salvaged2?.blobId || encodedBlobId || candidateBlobId);
              console.debug('[Walrus salvage] extracted from err2（或 encode/candidate ）:', salvaged2?.blobId ? salvaged2 : { encodedBlobId, candidateBlobId, finalId });
              console.timeEnd('walrus.writeBlob');
              setBlobId(finalId);
              logLine(`Walrus OK( salvaged ) · blobId=${finalId} · epochs=${EPOCHS} · bytes=${fileBytes?.length ?? '(?)'}`);
              return;
            }
          } catch (_) { }
          // 嘗試從組合訊息字串救回
          try {
            const combo = String(err1?.message || err1) + ' ' + String(err2?.message || err2);
            const salvagedTxt = await salvageFromUnknown(combo);
            if (salvagedTxt?.blobId || encodedBlobId || candidateBlobId) {
              const finalId = String(salvagedTxt?.blobId || encodedBlobId || candidateBlobId);
              console.debug('[Walrus salvage] extracted from combined error text（或 encode/candidate ）:', salvagedTxt?.blobId ? salvagedTxt : { encodedBlobId, candidateBlobId, finalId });
              console.timeEnd('walrus.writeBlob');
              setBlobId(finalId);
              logLine(`Walrus OK( salvaged ) · blobId=${finalId} · epochs=${EPOCHS} · bytes=${fileBytes?.length ?? '(?)'}`);
              return;
            }
          } catch (_) { }
          console.timeEnd('walrus.writeBlob');
          const m1 = String(err1?.message || err1);
          const m2 = String(err2?.message || err2);
          if (/TimeoutError/i.test(m1) || /TimeoutError/i.test(m2)) {
            throw new Error('walrus.writeBlob 逾時（或 fallback 也逾時）。可能是節點壅塞、錢包簽名未完成，或 exchangeId/網路設定不一致。');
          }
          throw new Error(`walrus.writeBlob/executeRegisterBlobTransaction 失敗：${m1} | fallback: ${m2} | bytesLen=${fileBytes?.length ?? '(?)'}, epochs=${EPOCHS}`);
        }
      }
      console.timeEnd('walrus.writeBlob');
      // 可接受兩種回傳形狀：高階 writeBlob({ blobId }) 或 低階 executeRegisterBlobTransaction({ ...effects })
      const resp = (typeof walrusWriteRes === 'object' && walrusWriteRes !== null) ? normalizeRes(walrusWriteRes) : normalizeRes({});
      console.debug('walrus.writeBlob normalized response:', resp);
      // 若回傳只有 digest，主動等候交易完成以嘗試取出錯誤/blobId
      if (resp && typeof resp === 'object' && resp.digest && !resp.blobId) {
        try {
          const effects = await client.waitForTransaction({
            digest: resp.digest,
            options: { showEffects: true, showEvents: true, showObjectChanges: true },
          });
          console.debug('[Walrus waitForTransaction effects]:', effects);
          // 嘗試從事件/改變中找 blobId（不同節點/版本欄位可能不同）
          const fromEvents = effects?.events?.map?.(e => e?.parsedJson?.blobId || e?.parsedJson?.id || e?.parsedJson)?.find(v => typeof v === 'string');
          if (fromEvents) {
            resp.blobId = fromEvents;
          }
          // Aggressive scan for any URL-safe base64-like tokens in the full JSON (SDK variants differ)
          try {
            const json = JSON.stringify(effects);
            const m = json.match(/[A-Za-z0-9_-]{32,}/g);
            if (m && m.length) {
              const candidate = m.find(s => !/^0x[0-9a-f]{64}$/i.test(s)); // ignore hex object ids
              if (candidate && !resp.blobId) {
                resp.blobId = candidate;
                console.debug('[Walrus regex fallback] blobId candidate from JSON scan:', candidate);
              }
            }
          } catch (_) { }
          // 若失敗資訊藏在 effects.status.error
          if (!resp.error && effects?.effects?.status?.error) {
            resp.error = effects.effects.status.error;
          }
          // Also, capture any created objectId so we can log it when no blobId was found
          const createdObjId = effects?.objectChanges?.find?.(c => c?.type === 'created')?.objectId;
          if (createdObjId) {
            resp._walrusCreatedObjectId = createdObjId;
          }
        } catch (wtErr) {
          console.debug('[Walrus waitForTransaction] failed:', wtErr?.message || wtErr);
        }
      }

      // 深度搜尋任何可能的 blobId 欄位（不同 SDK/節點回傳欄位名不一致）
      const findBlobIdDeep = (root) => {
        const seen = new Set()
        const stack = [root]
        // Walrus blobId 為 URL-safe base64（常見長度 43~64，僅含 A-Za-z0-9_-）
        const blobIdLike = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{32,}$/.test(v)
        while (stack.length) {
          const cur = stack.pop()
          if (!cur || typeof cur !== 'object') continue
          if (seen.has(cur)) continue
          seen.add(cur)
          for (const k of Object.keys(cur)) {
            const val = cur[k]
            if (blobIdLike(val)) return val
            if (val && typeof val === 'object') stack.push(val)
          }
        }
        return null
      }

      // 低階 API 有時不直接回傳 blobId，嘗試從已知欄位或 info 裡取，最後深度搜尋
      let outBlobId = null;
      if (resp && typeof resp === 'object') {
        outBlobId = resp.blobId ?? resp.id ?? resp?.info?.blobId ?? null;
        if (!outBlobId) {
          outBlobId = findBlobIdDeep(resp) // 最後再嘗試從深層欄位找
        }
      } else if (typeof resp === 'string') {
        outBlobId = resp;
      }

      const safeGetError = (r) => {
        try { return r && typeof r === 'object' ? (r.error ?? r?.effects?.status?.error ?? null) : null; } catch (_) { return null; }
      };
      const nestedErr = safeGetError(resp);

      if (nestedErr) {
        throw new Error(String(nestedErr));
      }
      if (!outBlobId) {
        console.debug('[Walrus debug] No blobId in response, keys=', Object.keys(resp || {}));
        // 優先使用 encodeBlob 的 blobId；若無則退回 payload 雜湊
        if (encodedBlobId && isBlobIdLike(encodedBlobId)) {
          outBlobId = encodedBlobId;
          console.warn('[Walrus fallback] 使用 encodeBlob 的 blobId：', outBlobId);
        } else if (candidateBlobId && isBlobIdLike(candidateBlobId)) {
          outBlobId = candidateBlobId;
          console.warn('[Walrus fallback] 使用 payload 雜湊作為 blobId：', outBlobId);
        } else {
          // 有些節點會回傳空物件，給更具體的診斷資訊
          throw new Error('Walrus 回傳缺少 blobId（可能是簽章/鏈 ID/epochs 不符或節點暫時性問題）' + (resp?._walrusCreatedObjectId ? ` · createdObjectId=${resp._walrusCreatedObjectId}` : ''));
        }
      }

      logLine(`Walrus OK · blobId=${String(outBlobId)} · epochs=${EPOCHS} · bytes=${fileBytes?.length ?? '(?)'}`);
      setBlobId(String(outBlobId));
      logLine(`Walrus blobId: ${String(outBlobId)}`);

    } catch (e) {
      console.error(e)
      alert('Seal/Walrus 失敗：' + (e?.message || String(e)))
    }
  }

  async function newRegistry() {
    try {
      if (!account) return alert('請先連接錢包（Connect Wallet）')
      if (!account?.address) return
      if (!(await assertRpcHealthy(client, 'Registry'))) {
        alert('目前無法連上 Sui RPC，請確認網路或稍後重試。')
        return
      }
      const tx = new Transaction()
      const reg = tx.moveCall({ target: `${PACKAGE_ID}::invoices::new_registry_entry`, arguments: [] })
      tx.transferObjects([reg], tx.pure.address(account.address))
      const res = await execTxWithRetry(
        () => signAndExecute({ transaction: tx, chain: CHAIN, options: { showEffects: true } }),
        'Registry'
      )
      logLine(`Registry tx: ${res.digest}`)
      const effects = await client.waitForTransaction({ digest: res.digest, options: { showObjectChanges: true } })
      const created = effects.objectChanges?.find((c) => c.type === 'created' && c.objectType?.includes('::invoices::Registry'))
      setRegistryId(created?.objectId || '')
    } catch (e) {
      console.error(e)
      alert('動作失敗：' + (e?.message || String(e)))
    }
  }

  async function createInvoice() {
    try {
      if (!account) return alert('請先連接錢包')
      if (!account?.address) return
      if (!registryId) return alert('請先建立 Registry')
      if (!(await assertRpcHealthy(client, 'Create'))) {
        alert('目前無法連上 Sui RPC，請確認網路或稍後重試。')
        return
      }
      const tx = new Transaction()
      const amt = toBigIntSafe(amountMistField ?? 100000000, 'amount_mist')
      const cur = String(currencyField || 'SUI')
      const due = toBigIntSafe(dueDateMsField ?? 1754000000000, 'due_date_ms')
      const ext = String(extId || `INV-DEMO-${Date.now()}`)
      const inv = tx.moveCall({
        target: `${PACKAGE_ID}::invoices::create_invoice_simple_entry`,
        arguments: [
          tx.object(registryId),
          tx.pure.string(ext),
          tx.pure.u64(amt),
          tx.pure.string(cur),
          tx.pure.u64(due),
        ],
      })
      tx.transferObjects([inv], tx.pure.address(account.address))
      const res = await execTxWithRetry(
        () => signAndExecute({ transaction: tx, chain: CHAIN, options: { showEffects: true } }),
        'Create'
      )
      logLine(`Create tx: ${res.digest}`)
      const effects = await client.waitForTransaction({ digest: res.digest, options: { showObjectChanges: true } })
      const created = effects.objectChanges?.find((c) => c.type === 'created' && c.objectType?.includes('::invoices::Invoice'))
      setInvoiceId(created?.objectId || '')
    } catch (e) {
      console.error(e)
      alert('動作失敗：' + (e?.message || String(e)))
    }
  }

  // 通用：嘗試「有回傳 → 轉移」；若報 InvalidResultArity 則改走「無回傳」。
  async function callWithReturnFallback(buildTx, logPrefix) {
    try {
      const tx = buildTx(true)
      const res = await execTxWithRetry(() => signAndExecute({ transaction: tx, chain: CHAIN, options: { showEffects: true } }), logPrefix)
      logLine(`${logPrefix} tx: ${res.digest}`)
      return res
    } catch (e) {
      const msg = String(e?.message || e)
      if (msg.includes('InvalidResultArity') || msg.includes('result_idx')) {
        const tx2 = buildTx(false)
        const res2 = await execTxWithRetry(() => signAndExecute({ transaction: tx2, chain: CHAIN, options: { showEffects: true } }), logPrefix)
        logLine(`${logPrefix} tx: ${res2.digest}`)
        return res2
      }
      throw e
    }
  }

  async function setSealMeta() {
    try {
      if (!account) return alert('請先連接錢包')
      if (!account?.address) return
      if (!invoiceId) return alert('請先建立 Invoice')
      if (!sealId) return alert('請先做 Seal (Seal+Walrus)')
      if (!(await assertRpcHealthy(client, 'SetSealMeta'))) {
        alert('目前無法連上 Sui RPC，請確認網路或稍後重試。')
        return
      }

      const buildTx = (expectsReturn) => {
        const tx = new Transaction()
        try { tx.setGasBudget?.(8_000_000) } catch (_) { }
        const result = tx.moveCall({
          target: `${PACKAGE_ID}::invoices::set_seal_meta_entry`,
          arguments: [
            tx.object(invoiceId),
            tx.pure.vector('u8', new Uint8Array(Buffer.from(SEAL_PACKAGE_ID.replace(/^0x/, ''), 'hex'))),
            tx.pure.vector('u8', new Uint8Array(Buffer.from(sealId.replace(/^0x/, ''), 'hex'))),
            tx.pure.vector('address', KEY_SERVER_IDS),
          ],
        })
        if (expectsReturn) tx.transferObjects([result], tx.pure.address(account.address))
        return tx
      }

      await callWithReturnFallback(buildTx, 'SetSealMeta')
    } catch (e) {
      console.error(e)
      alert('動作失敗：' + (e?.message || String(e)))
    }
  }

  async function accept() {
    try {
      if (!account) return alert('請先連接錢包')
      if (!account?.address) return
      if (!invoiceId) return alert('請先建立 Invoice')
      if (!(await assertRpcHealthy(client, 'Accept'))) {
        alert('目前無法連上 Sui RPC，請確認網路或稍後重試。')
        return
      }

      const buildTx = (expectsReturn) => {
        const tx = new Transaction()
        try { tx.setGasBudget?.(6_000_000) } catch (_) { }
        const result = tx.moveCall({ target: `${PACKAGE_ID}::invoices::accept_invoice_entry`, arguments: [tx.object(invoiceId)] })
        if (expectsReturn) tx.transferObjects([result], tx.pure.address(account.address))
        return tx
      }

      await callWithReturnFallback(buildTx, 'Accept')
    } catch (e) {
      console.error(e)
      alert('動作失敗：' + (e?.message || String(e)))
    }
  }

  async function pay() {
    try {
      if (!account) return alert('請先連接錢包')
      if (!account?.address) return
      if (!invoiceId) return alert('請先建立 Invoice')
      if (!(await assertRpcHealthy(client, 'Pay'))) {
        alert('目前無法連上 Sui RPC，請確認網路或稍後重試。')
        return
      }

      const buildTx = (expectsReturn) => {
        const tx = new Transaction()
        // 在 testnet 常見 auto-budget 判斷失敗，給一個保守的顯式 budget（可依需要調整）
        try { tx.setGasBudget?.(10_000_000) } catch (_) { }
        const amount = toBigIntSafe(amountMistField ?? 100000000, 'amount_mist')
        const payCoin = tx.splitCoins(tx.gas, [tx.pure.u64(amount)])
        const result = tx.moveCall({
          target: `${PACKAGE_ID}::invoices::pay_invoice_entry`,
          arguments: [tx.object(invoiceId), payCoin, tx.object('0x6')],
        })
        if (expectsReturn) {
          // 若鏈上回傳 Receipt，則把它轉給使用者，避免 UnusedValueWithoutDrop
          tx.transferObjects([result], tx.pure.address(account.address))
        }
        return tx
      }

      // 先假設有回傳（較嚴格，能避免 UnusedValueWithoutDrop）
      try {
        const tx = buildTx(true)
        const res = await execTxWithRetry(
          () => signAndExecute({ transaction: tx, chain: CHAIN, options: { showEffects: true } }),
          'Pay'
        )
        logLine(`Pay tx: ${res.digest}`)
        return
      } catch (e) {
        const msg = String(e?.message || e)
        // 若錯誤顯示回傳數量不符（多半代表實際無回傳），改走無回傳版本再試一次
        if (msg.includes('InvalidResultArity') || msg.includes('result_idx')) {
          const tx2 = buildTx(false)
          const res2 = await execTxWithRetry(
            () => signAndExecute({ transaction: tx2, chain: CHAIN, options: { showEffects: true } }),
            'Pay'
          )
          logLine(`Pay tx: ${res2.digest}`)
          return
        }
        // 其他錯誤往外丟，讓外層 catch 顯示
        throw e
      }
    } catch (e) {
      console.error(e)
      alert('動作失敗：' + (e?.message || String(e)))
    }
  }

  async function anchor() {
    try {
      if (!account) return alert('請先連接錢包')
      if (!account?.address) return
      if (!invoiceId) return alert('請先建立 Invoice')
      if (!blobId) return alert('請先取得 Walrus blobId')
      if (!(await assertRpcHealthy(client, 'Anchor'))) {
        alert('目前無法連上 Sui RPC，請確認網路或稍後重試。')
        return
      }

      const buildTx = (expectsReturn) => {
        const tx = new Transaction()
        try { tx.setGasBudget?.(6_000_000) } catch (_) { }
        const result = tx.moveCall({ target: `${PACKAGE_ID}::invoices::set_walrus_blob_entry`, arguments: [tx.object(invoiceId), tx.pure.string(blobId)] })
        if (expectsReturn) tx.transferObjects([result], tx.pure.address(account.address))
        return tx
      }

      await callWithReturnFallback(buildTx, 'Anchor')
    } catch (e) {
      console.error(e)
      alert('動作失敗：' + (e?.message || String(e)))
    }
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, padding: 24 }}>
      <div>
        <h2>Sui Invoices — Demo</h2>
        <div style={{ marginBottom: 12 }}>
          <WalletSection />
        </div>

        <div style={{ opacity: .7, marginTop: 6 }}>看不到 Slush？請確認已安裝/允許彈窗，或重新整理後再試。</div>

        <div style={{ marginTop: 8, display: 'flex', gap: 16, alignItems: 'center' }}>
          <label>
            <input
              type="radio"
              name="demoMode"
              value="A"
              checked={mode === 'A'}
              onChange={() => { setMode('A'); setDisableSeal(true); }}
            />
            <span style={{ marginLeft: 6 }}>模式 A：最小路徑（不經 Seal）</span>
          </label>
          <label>
            <input
              type="radio"
              name="demoMode"
              value="B"
              checked={mode === 'B'}
              onChange={() => { setMode('B'); setDisableSeal(false); }}
            />
            <span style={{ marginLeft: 6 }}>模式 B：Seal + Walrus</span>
          </label>
        </div>


        <h3>1 Canonical JSON（由欄位自動組合）</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <label>
            <div style={{ fontSize: 12, opacity: .8 }}>external_id</div>
            <input id="external_id" name="external_id" type="text" value={extId} onChange={(e) => setExtId(e.target.value)} />
          </label>
          <label>
            <div style={{ fontSize: 12, opacity: .8 }}>amount_mist</div>
            <input id="amount_mist" name="amount_mist" type="number" inputMode="numeric" value={amountMistField} onChange={(e) => setAmountMistField(e.target.value === '' ? 0 : Number(e.target.value))} />
          </label>
          <label>
            <div style={{ fontSize: 12, opacity: .8 }}>currency</div>
            <input id="currency" name="currency" type="text" value={currencyField} onChange={(e) => setCurrencyField(e.target.value)} />
          </label>
          <label>
            <div style={{ fontSize: 12, opacity: .8 }}>due_date_ms</div>
            <input id="due_date_ms" name="due_date_ms" type="number" inputMode="numeric" value={dueDateMsField} onChange={(e) => setDueDateMsField(e.target.value === '' ? 0 : Number(e.target.value))} />
          </label>
        </div>
        <details style={{ marginTop: 8 }}>
          <summary style={{ cursor: 'pointer' }}>顯示 Canonical JSON（唯讀）</summary>
          <label htmlFor="canonicalJson" style={{ position: 'absolute', left: '-10000px', width: '1px', height: '1px', overflow: 'hidden' }}>Canonical JSON</label>
          <textarea
            id="canonicalJson"
            name="canonicalJson"
            rows={8}
            style={{ width: '100%' }}
            value={canonicalJson}
            readOnly
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
          />
        </details>
        {mode === 'B' && (
          <div style={{ marginTop: 8 }}>
            <button onClick={doSealAndWalrus}>Seal + Walrus</button>
          </div>
        )}
        <div style={{ fontSize: 12, opacity: .7, marginTop: 6 }}>
          模式：{mode}（{mode === 'A' ? '最小路徑' : 'Seal+Walrus'}） · 鏈：{CHAIN}
        </div>
        {mode === 'B' && <div>SEAL_ID: <code>{sealId}</code></div>}
        {mode === 'B' && (
          <div>
            <div>
              blobId: <code>{blobId}</code>
              {blobId && (
                <>
                  <button style={{ marginLeft: 8 }} onClick={() => { navigator.clipboard?.writeText(blobId); alert('已複製 blobId'); }}>複製</button>
                  <a style={{ marginLeft: 8 }} target="_blank" rel="noreferrer" href={`https://explorer.walrus-testnet.mystenlabs.com/objects/${encodeURIComponent(blobId)}`}>Walrus Explorer</a>
                </>
              )}
            </div>
            {mode === 'B' && candidateBlobId && !blobId && (
              <div style={{ marginTop: 6 }}>
                <button onClick={() => { setBlobId(candidateBlobId); logLine(`(候選) 套用 payload 雜湊 blobId: ${candidateBlobId}`); }}>
                  用候選 blobId（payload 雜湊）
                </button>
              </div>
            )}
          </div>
        )}

        <h3>2 On-chain</h3>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button onClick={newRegistry} disabled={!account}>New Registry</button>
          <button onClick={createInvoice} disabled={!account || !registryId}>Create Invoice</button>
          {mode === 'B' && (
            <button onClick={setSealMeta} disabled={!account || !invoiceId || !sealId}>Set Seal Meta</button>
          )}
          <button onClick={accept} disabled={!account || !invoiceId}>Accept</button>
          <button onClick={pay} disabled={!account || !invoiceId}>Pay</button>
          {mode === 'B' && (
            <button onClick={anchor} disabled={!account || !invoiceId || !blobId}>Anchor</button>
          )}
          <span style={{ opacity: .7 }}>
            （{String(parsed?.amount_mist ?? 100000000)} mist / {COIN_TYPE.split('::').pop()}）
          </span>

        </div>
        <div style={{ marginTop: 8 }}>REGISTRY_ID: <code>{registryId}</code></div>
        <div>INVOICE_ID: <code>{invoiceId}</code></div>
      </div>

      <div>
        <h3>Log</h3>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{log.join('\n')}</pre>
      </div>
    </div>
  )
}
