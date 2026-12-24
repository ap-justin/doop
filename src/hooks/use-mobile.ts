import { useEffect, useState } from 'react'

/* `max-md:` in JS, written as Tailwind writes it from --breakpoint-md in
   styles.css: below this the canvas swaps its rails for sheets and the
   dashboard hides its sidebar. Change both together, and keep the rem and the
   `<`: a px or `max-width` query parts from `md:` at the boundary, or for
   anyone with a larger browser font size. */
export const MOBILE_QUERY = '(width < 56.3125rem)'

/** One shared breakpoint for the dashboard rail and canvas workspace. */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => window.matchMedia(MOBILE_QUERY).matches)

  useEffect(() => {
    const query = window.matchMedia(MOBILE_QUERY)
    const sync = () => setMobile(query.matches)
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])

  return mobile
}
