/**
 * ============================================================
 *  心情记录 App — Service Worker (sw.js)
 * ============================================================
 *
 *  功能：
 *  1. 缓存应用核心资源（HTML/CSS/JS/图标），实现离线访问
 *  2. 拦截网络请求，优先从缓存读取，缓存无则从网络获取并缓存
 *
 *  策略：Cache First（缓存优先）
 *  - 适合不频繁变动的静态资源
 *  - Chart.js 从 CDN 加载，也会被缓存
 *
 *  注意：
 *  - 用户数据存储在 IndexedDB，不经过 Service Worker
 *  - 修改 sw.js 后需要更新 CACHE_VERSION 才能让浏览器重新缓存
 * ============================================================
 */

/** 缓存版本号（修改任何缓存资源后递增此值） */
const CACHE_VERSION = 'v1';
const CACHE_NAME = `mood-diary-${CACHE_VERSION}`;

/**
 * 需要预缓存的资源列表
 * 使用相对路径，因为这些资源和应用在同一目录下
 */
const PRECACHE_URLS = [
    './',
    './index.html',
    './style.css',
    './app.js',
    './chart.min.js',
    './manifest.json',
];

// ================================================================
//  Install 事件：预缓存核心资源
// ================================================================
self.addEventListener('install', (event) => {
    console.log('[SW] Install');
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => {
                console.log('[SW] 预缓存资源');
                // 使用 addAll 批量缓存，如果任何一个资源失败则整个安装失败
                return cache.addAll(PRECACHE_URLS);
            })
            .then(() => {
                // 立即激活新的 Service Worker，不等待旧 SW 被替换
                return self.skipWaiting();
            })
            .catch((err) => {
                // CDN 资源可能加载失败（如网络问题），不应阻塞安装
                console.warn('[SW] 部分资源预缓存失败:', err);
                return self.skipWaiting();
            })
    );
});

// ================================================================
//  Activate 事件：清理旧版本缓存
// ================================================================
self.addEventListener('activate', (event) => {
    console.log('[SW] Activate');
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames
                    .filter((name) => name !== CACHE_NAME) // 找出所有非当前版本的缓存
                    .map((name) => {
                        console.log('[SW] 删除旧缓存:', name);
                        return caches.delete(name); // 删除旧缓存
                    })
            );
        }).then(() => {
            // 立即接管所有页面（不需要刷新页面）
            return self.clients.claim();
        })
    );
});

// ================================================================
//  Fetch 事件：拦截网络请求，缓存优先策略
// ================================================================
self.addEventListener('fetch', (event) => {
    // 只处理 GET 请求（非 GET 请求如 POST 不缓存）
    if (event.request.method !== 'GET') return;

    event.respondWith(
        caches.match(event.request)
            .then((cachedResponse) => {
                if (cachedResponse) {
                    // 缓存命中，直接返回缓存内容
                    return cachedResponse;
                }
                // 缓存未命中，从网络获取
                return fetch(event.request)
                    .then((networkResponse) => {
                        // 只缓存成功的响应
                        if (networkResponse && networkResponse.status === 200) {
                            // 克隆响应（因为 response 只能被消费一次）
                            const responseToCache = networkResponse.clone();
                            caches.open(CACHE_NAME).then((cache) => {
                                cache.put(event.request, responseToCache);
                            });
                        }
                        return networkResponse;
                    })
                    .catch(() => {
                        // 网络请求失败，返回离线提示（仅对 HTML 请求）
                        if (event.request.headers.get('accept')?.includes('text/html')) {
                            return new Response(
                                '<html><body style="display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;color:#666;">' +
                                '<div style="text-align:center;"><p style="font-size:48px;margin-bottom:16px;">📵</p>' +
                                '<p>网络不可用，请检查连接后重试</p></div></body></html>',
                                { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
                            );
                        }
                    });
            })
    );
});
