import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles.css'
import './macos.css'
import '@xterm/xterm/css/xterm.css'

if (/Mac/.test(navigator.platform)) {
  document.documentElement.dataset.platform = 'mac'
  window.ttmux?.window?.onFullScreenChange?.((full) => {
    if (full) document.documentElement.dataset.fullscreen = 'true'
    else delete document.documentElement.dataset.fullscreen
  })
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
