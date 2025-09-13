import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import { SuiClientProvider, createNetworkConfig, WalletProvider } from '@mysten/dapp-kit'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@mysten/dapp-kit/dist/index.css'

const FULLNODE_URL = import.meta.env.VITE_FULLNODE_URL || 'https://fullnode.testnet.sui.io:443'
const CHAIN = (import.meta.env.VITE_CHAIN || 'sui:testnet').trim()

console.log('[Sui RPC]', FULLNODE_URL)

const { networkConfig } = createNetworkConfig({
  testnet: { url: FULLNODE_URL },
})

const queryClient = new QueryClient()

// 注意：這裡移除了 <React.StrictMode> 包裝，
// 以避免在開發模式下出現 dapp-kit Dialog uncontrolled/controlled 警告。
// 僅影響 dev 體驗，不影響 production build。
ReactDOM.createRoot(document.getElementById('root')).render(
  <QueryClientProvider client={queryClient}>
    <SuiClientProvider networks={networkConfig} defaultNetwork={CHAIN.split(':').pop() || 'testnet'}>
      <WalletProvider features={{ suiNS: false }}>
        <App />
      </WalletProvider>
    </SuiClientProvider>
  </QueryClientProvider>,
)