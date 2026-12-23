const CACHE_NAME = 'krikbuzz-pwa-v2'
const PRECACHE_URLS = ['/manifest.webmanifest']
const CACHEABLE_DESTINATIONS = new Set(['script', 'style', 'image', 'font'])

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/') || url.pathname === '/api' || url.pathname.startsWith('/ws')) return
  if (request.mode === 'navigate' || request.destination === 'document' || url.pathname.endsWith('.html')) return

  event.respondWith((async () => {
    try {
      const response = await fetch(request)
      const contentType = response.headers.get('content-type') || ''
      if (
        response.ok &&
        CACHEABLE_DESTINATIONS.has(request.destination) &&
        !contentType.includes('text/html')
      ) {
        const cache = await caches.open(CACHE_NAME)
        await cache.put(request, response.clone())
      }
      return response
    } catch {
      const cachedResponse = await caches.match(request)
      if (cachedResponse) return cachedResponse
      return Response.error()
    }
  })())
})
