// CLI 登录只在系统浏览器中完成，不将授权链接加入内置浏览器标签或 URL 探测缓存。
export function isClaudeSignIn(url:URL):boolean {
  return url.protocol==='https:'&&!url.username&&!url.password&&
    /(^|\.)(claude\.ai|anthropic\.com|claude\.com)$/i.test(url.hostname)&&
    /^\/(?:oauth2?|auth|login|sign-in|authorize)(?:\/|$)/i.test(url.pathname)
}
