/**
 * A challenge is a site saying it does not want an automated client here. trawl stops the
 * host for the run when it sees one; it never retries, and never switches to the browser.
 */
export function detectChallenge(
  status: number,
  headers: Headers | Record<string, string>,
  body: string,
): string | null {
  const header = (name: string) =>
    headers instanceof Headers ? headers.get(name) : (headers[name] ?? null)

  if (header('cf-mitigated')?.toLowerCase() === 'challenge') return 'Cloudflare challenge'
  if (header('x-vercel-mitigated')?.toLowerCase() === 'challenge')
    return 'Vercel Security Checkpoint'
  if (status !== 403 && status !== 429 && status !== 503) return null

  const head = body.slice(0, 20_000)
  if (/<title>\s*Vercel Security Checkpoint/i.test(head)) return 'Vercel Security Checkpoint'
  if (/<title>\s*(Just a moment|Attention Required! \| Cloudflare)/i.test(head)) {
    return 'Cloudflare challenge'
  }
  // `challenges.cloudflare.com` and `cf-chl-widget` belong to Turnstile, the form widget that
  // ordinary pages carry, so neither says that this page is a challenge.
  if (/cf-chl-(?!widget)|cf_chl_opt/i.test(head)) return 'Cloudflare challenge'
  if (/_Incapsula_Resource|incident_id/i.test(head)) return 'Imperva challenge'
  if (/captcha-delivery\.com|datadome/i.test(head)) return 'DataDome challenge'
  if (/px-captcha|perimeterx/i.test(head)) return 'HUMAN challenge'
  if (/akamai.*bot manager|ak_bmsc/i.test(head)) return 'Akamai challenge'
  return null
}

/** A page whose content only exists after its JavaScript runs. */
export function looksLikeAppShell(html: string, textLength: number): boolean {
  if (textLength >= 200) return false
  // `[^<>]` stops at the next tag; `[^>]` would read on to the end of a page of unclosed tags,
  // once for each of them.
  if (/<[a-z][^<>]*\sid=["'](root|app|__next|__nuxt|___gatsby|svelte)["']/i.test(html)) return true
  if (/<app-root[\s>]/i.test(html)) return true
  return /<noscript[^<>]*>[\s\S]{0,400}?javascript[\s\S]{0,400}?<\/noscript>/i.test(html)
}
