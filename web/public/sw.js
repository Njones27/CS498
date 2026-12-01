// Bump CACHE_VERSION on new releases to invalidate stale static assets and precached files.
const CACHE_VERSION = 'v3'
const CACHE_NAME = `parking-app-${CACHE_VERSION}`
const API_CACHE_NAME = `parking-api-${CACHE_VERSION}`

const STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './favicon.svg',
  './icons.svg',
  './apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  './fonts/inter-latin.woff2',
  './fonts/jetbrains-mono-latin.woff2',
  './fonts/barlow-500-latin.woff2',
  './fonts/barlow-600-latin.woff2',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  const validCaches = new Set([CACHE_NAME, API_CACHE_NAME])
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !validCaches.has(key))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

const driverRequests = new Map()

function offlineResponse() {
  return new Response(
    JSON.stringify({ error: 'offline', message: 'You are currently offline' }),
    { status: 503, headers: { 'Content-Type': 'application/json' } },
  )
}

function fetchDriverApi(event, url, revalidateInBackground) {
  const key = url.href
  let state = driverRequests.get(key)
  if (!state) {
    state = { started: 0, applied: 0, pending: 0, updates: Promise.resolve() }
    driverRequests.set(key, state)
  }
  const sequence = ++state.started
  state.pending++

  const cache = caches.open(API_CACHE_NAME).catch(() => null)
  const cached = cache.then((store) => store?.match(key)).catch(() => undefined)
  const network = fetch(event.request, { cache: 'no-store' })
    .then(async (response) => {
      if (!response.ok && response.status !== 404) return response

      // Serialize writes and eviction so a slow older response can't overwrite a newer result.
      const update = state.updates.then(async () => {
        if (sequence < state.applied) return
        state.applied = sequence
        const store = await cache
        if (store) {
          if (response.ok) await store.put(key, response.clone())
          else await store.delete(key)
        }
      })
      state.updates = update.catch(() => {})
      await state.updates

      if (revalidateInBackground && (await cached)) {
        const data = await response.clone().json().catch(() => null)
        const clients = await self.clients.matchAll({ type: 'window' }).catch(() => [])
        if (sequence === state.started && (data !== null || response.status === 404)) {
          for (const client of clients) {
            client.postMessage({
              type: 'SW_API_REVALIDATED',
              pathname: url.pathname,
              status: response.status,
              data,
            })
          }
        }
      }
      return response
    })
    .finally(() => {
      if (--state.pending === 0) driverRequests.delete(key)
    })

  return { cached, network }
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)

  // Only handle GET requests
  if (request.method !== 'GET') return

  // Navigation requests: Network-first, fallback to cached index.html
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const clone = response.clone()
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone))
          }
          return response
        })
        .catch(async () => {
          const cached = await caches.match(request)
          if (cached) return cached
          return caches.match('./index.html')
        }),
    )
    return
  }

  // Public driver API calls:
  // - /api/lots and /api/lots/:lotId/status use stale-while-revalidate for instant repeat
  //   visits, unless X-Fresh: 1 is set (Refresh button), which goes network-first.
  // - /api/lots/:lotId uses network-first with cache fallback.
  // Explicitly excludes admin endpoints, auth endpoints, or photo/upload assets.
  const isSwrDriverApi =
    /\/api\/lots(?:\/[^/]+\/status)?$/.test(url.pathname) &&
    !url.pathname.includes('/admin/')
  const isPublicDriverApi =
    /\/api\/lots(?:\/[^/]+(?:\/status)?)?$/.test(url.pathname) &&
    !url.pathname.includes('/admin/')

  if (isPublicDriverApi && url.origin === self.location.origin) {
    const revalidateInBackground = isSwrDriverApi && request.headers.get('X-Fresh') !== '1'
    const { cached, network } = fetchDriverApi(event, url, revalidateInBackground)
    event.waitUntil(network.catch(() => {}))
    event.respondWith(
      revalidateInBackground
        ? cached.then((response) => response || network.catch(offlineResponse))
        : network.catch(async () => (await cached) || offlineResponse()),
    )
    return
  }

  // For any other /api/ requests (admin, auth, snapshots), do not cache or intercept.
  if (url.pathname.includes('/api/')) {
    return
  }

  // Static assets (CSS, JS, Fonts, Images): Cache-first with network fallback
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached
      return fetch(request).then((response) => {
        if (response.ok && url.origin === location.origin) {
          const clone = response.clone()
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone))
        }
        return response
      })
    }),
  )
})
