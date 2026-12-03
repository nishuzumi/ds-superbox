/** Shared zero-dependency X cookie parser for both backend ingestion and frontend live presence detection. */
export const X_COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/

export interface ParsedXCookies {
  authToken?: string
  ct0?: string
  invalid?: 'auth_token' | 'ct0'
}

function unescapeQuoted(value: string, quote: string): string {
  return value.replace(/\\([\\"'])/g, '$1').replace(new RegExp(`\\\\${quote}`, 'g'), quote)
}

/** Extracts `auth_token` and `ct0` from a raw Cookie string, Cookie header, or bash/Windows `Copy as cURL` command. */
export function parseXCookies(raw: string): ParsedXCookies {
  const normalized = raw.replace(/\^\r?\n/g, ' ').replace(/\^([\\"'^%&|<>])/g, '$1')
  const header = /(?:^|\s)(?:-b|--cookie|-H|--header)(?:[=\t ]+)(?:\$)?(['"])((?:\\.|(?!\1)[\s\S])*)\1/g
  const input = /^\s*curl(?:\.exe)?\s/i.test(normalized)
    ? Array.from(normalized.matchAll(header), match => {
      const value = unescapeQuoted(match[2] ?? '', match[1]!)
      return /^-(?:H|-header)[=\s]/.test(match[0].trimStart()) && !/^cookie:/i.test(value) ? '' : value
    }).join(';')
    : normalized
  const values = new Map<string, string>()
  const pairs = /(?:^|;)\s*(?:[Cc][Oo][Oo][Kk][Ii][Ee]:[\t ]*)?(auth_token|ct0)=([^;]*)/g
  for (const match of input.matchAll(pairs)) {
    const name = match[1] as 'auth_token' | 'ct0'
    const value = match[2]!.replace(/^[\t ]+|[\t ]+$/g, '').replace(/^(['"])(.*)\1$/, '$2')
    if (!X_COOKIE_VALUE.test(value) || value.length > 4096 || (values.has(name) && values.get(name) !== value)) {
      return { invalid: name }
    }
    values.set(name, value)
  }
  const authToken = values.get('auth_token')
  const ct0 = values.get('ct0')
  return { ...(authToken ? { authToken } : {}), ...(ct0 ? { ct0 } : {}) }
}
