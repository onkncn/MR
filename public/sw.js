/* 会议白板 Service Worker —— 静态路由(Safari27/Chrome123+ addRoutes) + 离线壳 + 推送
   策略：app 壳 network-first（在线恒新，绝不吐旧缓存）；/socket.io、/api 永远网络直通。
   addRoutes 不支持时由 fetch 里的手写旁路保证正确性（双保险）。 */
const CACHE = 'mr-shell-v1'
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/manifest.webmanifest']
const BYPASS = ['/socket.io/', '/api/']

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      if (typeof event.addRoutes === 'function') {
        event.addRoutes([
          { condition: { urlPattern: '/socket.io/*' }, source: 'network' },
          { condition: { urlPattern: '/api/*' }, source: 'network' },
        ])
      }
    } catch (e) { /* 手写旁路兜底 */ }
    try {
      const cache = await caches.open(CACHE)
      await Promise.all(SHELL.map((u) => fetch(u, { cache: 'no-cache' })
        .then((r) => (r.ok ? cache.put(u, r.clone()) : undefined)).catch(() => {})))
    } catch (e) { /* ignore */ }
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k)
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET' || BYPASS.some((p) => req.url.includes(p))) return  // 手写旁路 → 交回网络

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const r = await fetch(req)
        if (r.ok) { const c = await caches.open(CACHE); c.put('/index.html', r.clone()).catch(() => {}) }
        return r
      } catch (e) {
        return (await caches.match('/index.html')) || Response.error()
      }
    })())
    return
  }
  const path = new URL(req.url).pathname
  if (/\.(js|css|webmanifest)$/.test(path)) {
    // 版本化资源 network-first：在线永远拿新版；离线回缓存（ignoreSearch 兼容 ?v=）
    event.respondWith((async () => {
      try {
        const r = await fetch(req)
        if (r.ok) { const c = await caches.open(CACHE); c.put(req, r.clone()).catch(() => {}) }
        return r
      } catch (e) {
        return (await caches.match(req, { ignoreSearch: true })) || Response.error()
      }
    })())
    return
  }
  // 其余静态（图标等）：cache-first + 网络回填
  event.respondWith((async () => {
    const c = await caches.open(CACHE)
    const hit = await caches.match(req, { ignoreSearch: true })
    if (hit) return hit
    try {
      const r = await fetch(req)
      if (r.ok) c.put(req, r.clone()).catch(() => {})
      return r
    } catch (e) { return Response.error() }
  })())
})

// ---- Web Push：有聚焦窗口 → 静默（数据）；后台 → 弹通知（防前台刷屏）----
self.addEventListener('push', (event) => {
  let d = { title: '会议消息', body: '' }
  try { d = Object.assign(d, event.data ? event.data.json() : {}) } catch (e) { /* 保底文案 */ }
  event.waitUntil((async () => {
    try {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      if (list.some((c) => c.focused)) return
      await self.registration.showNotification(d.title || '会议消息', { body: d.body || '', tag: 'mr-chat' })
    } catch (e) { /* ignore */ }
  })())
})
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const c of list) if ('focus' in c) return c.focus()
    return self.clients.openWindow('/')
  })())
})
