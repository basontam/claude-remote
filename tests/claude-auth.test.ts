import {expect,it} from 'vitest'
import {isClaudeSignIn} from '../src/shared/claudeAuth'

it('仅把官方 HTTPS 登录入口交给系统浏览器',()=>{
  for(const url of ['https://claude.ai/oauth/authorize','https://console.anthropic.com/login','https://platform.claude.com/auth/callback']){
    expect(isClaudeSignIn(new URL(url))).toBe(true)
  }
  for(const url of ['https://claude.ai.example.com/oauth','http://claude.ai/login','https://notclaude.ai/oauth','https://claude.ai/chat']){
    expect(isClaudeSignIn(new URL(url))).toBe(false)
  }
})
