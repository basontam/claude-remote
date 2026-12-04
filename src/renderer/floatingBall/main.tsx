import React from 'react'
import { createRoot } from 'react-dom/client'
import { AppNotice } from './AppNotice'
import './ball.css'
import FloatingBallApp from './App'

createRoot(document.getElementById('root')!).render(location.search === '?notice' ? <AppNotice /> : <FloatingBallApp />)
