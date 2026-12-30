/** The languages the interface is written in. The server validates its
 *  DEFAULT_LOCALE against this list; the client offers it in Settings. */
export const LOCALES = ['en', 'pt-BR', 'zh-CN', 'ru'] as const
export type Locale = (typeof LOCALES)[number]

/** What everyone reads when neither they nor the server picked a language. */
export const FALLBACK_LOCALE: Locale = 'en'

/** Each language named in itself, the way a language menu lists it. */
export const LOCALE_NAMES: Record<Locale, string> = {
  en: 'English',
  'pt-BR': 'Português (Brasil)',
  'zh-CN': '简体中文',
  ru: 'Русский',
}

export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((locale) => locale === value)
}

/** GET /api/locale-config: the language this server shows to anyone who has
 *  not picked one, and whether it runs in lean mode (server/lib/lean.ts), which
 *  the client reads before its first render to hide what lean mode turns off. */
export interface LocaleConfig {
  defaultLocale: Locale
  lean: boolean
}
