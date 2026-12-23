const CACHE_NAME = 'krikbuzz-pwa-v1'
const PRECACHE_URLS = ['/', '/index.html', '/manifest.webmanifest']
const CACHEABLE_DESTINATIONS = new Set(['script', 'style', 'image', 'font'])

async function precacheAppShell() {
  const cache = await caches.open(CACHE_NAME)
  await cache.addAll(PRECACHE_URLS)

  const index = await cache.match('/index.html')
  if (!index) throw new Error('The app shell could not be cached.')

  const html = await index.text()
  const assetPattern = /(?:src|href)=["']([^"']+\.(?:js|css|svg)(?:\?[^"']*)?)["']/g
  const assets = [...html.matchAll(assetPattern)].map((match) => match[1])
  if (assets.length > 0) await cache.addAll(assets)
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precacheAppShell()
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return

  event.respondWith((async () => {
    try {
      const response = await fetch(request)
      if (response.ok && CACHEABLE_DESTINATIONS.has(request.destination)) {
        const cache = await caches.open(CACHE_NAME)
        await cache.put(request, response.clone())
      }
      return response
    } catch {
      const cachedResponse = await caches.match(request)
      if (cachedResponse) return cachedResponse

      if (request.mode === 'navigate') {
        const appShell = await caches.match('/index.html') || await caches.match('/')
        if (appShell) return appShell
      }

      return Response.error()
    }
  })())
})
