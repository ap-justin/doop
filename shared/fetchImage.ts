const MAX_ASKS = 3

/** An image the server renders, asked for again while the renderer is busy (a 503). A PNG or JPG that
 *  has its page goes on without us, so asking again joins it or finds it done; one refused a slot
 *  starts over. */
export async function fetchImage(url: string, timeoutMs?: number): Promise<Response> {
  for (let asks = 1; ; asks++) {
    const res = await fetch(url, timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) })
    const retryAfter = res.headers.get('Retry-After')
    if (res.status !== 503 || !retryAfter || asks === MAX_ASKS) return res
    const seconds = Math.min(Number(retryAfter) || 0, 60)
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
  }
}
