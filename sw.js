/**
 * ============================================================
 *  心情记录 App — Service Worker (sw.js)
 * ============================================================
 *
 *  策略：离线优先（Offline First）+ 后台更新
 *
 *  工作流程：
 *  1. 首次访问：从网络加载所有资源并缓存 → 之后完全离线可用
 *  2. 再次访问：直接从缓存加载（秒开）→ 同时后台检查是否有更新
 *  3. 有更新时：新资源静默缓存 → 下次打开页面时自动使用新版本
 *  4. 完全离线：从缓存加载 → UI 上显示"离线模式"提示
 *
 *  用户数据（IndexedDB）不经过 Service Worker，不受缓存影响
 * ============================================================
 */

/** 缓存版本号（修改任何资源后递增此值，触发后台更新） */
const CACHE_VERSION = 'v3';
const CACHE_NAME = `mood-diary-${CACHE_VERSION}`;

/**
 * 需要预缓存的资源列表
 * 全部是本地文件，不依赖任何外部 CDN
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
//  Install 事件：预缓存所有核心资源
// ================================================================
self.addEventListener('install', (event) => {
    console.log('[SW] Install v' + CACHE_VERSION);
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(PRECACHE_URLS))
            .then(() => self.skipWaiting()) // 立即激活，不等旧 SW 退出
            .catch((err) => {
                console.warn('[SW] 预缓存失败:', err);
                return self.skipWaiting();
            })
    );
});

// ================================================================
//  Activate 事件：清理旧版本缓存，立即接管所有页面
// ================================================================
self.addEventListener('activate', (event) => {
    console.log('[SW] Activate v' + CACHE_VERSION);
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames
                    .filter((name) => name !== CACHE_NAME)
                    .map((name) => {
                        console.log('[SW] 删除旧缓存:', name);
                        return caches.delete(name);
                    })
            );
        }).then(() => self.clients.claim()) // 立即接管所有已打开的页面
    );
});

// ================================================================
//  Fetch 事件：离线优先策略
//
//  1. 优先从缓存读取 → 秒开，离线也能用
//  2. 缓存没有 → 从网络获取，成功后缓存备用
//  3. 网络也没有 → 对 HTML 请求返回离线提示页，其他请求返回空
// ================================================================
self.addEventListener('fetch', (event) => {
    // 只处理 GET 请求
    if (event.request.method !== 'GET') return;

    event.respondWith(
        caches.match(event.request).then((cachedResponse) => {
            if (cachedResponse) {
                // ✅ 缓存命中：直接返回缓存内容（离线也能用）
                // 同时在后台检查是否有更新（不阻塞当前请求）
                event.waitUntil(checkForUpdate(event.request));
                return cachedResponse;
            }

            // ❌ 缓存未命中：尝试从网络获取
            return fetch(event.request)
                .then((networkResponse) => {
                    // 网络成功：缓存响应，下次直接用缓存
                    if (networkResponse && networkResponse.status === 200) {
                        const responseToCache = networkResponse.clone();
                        caches.open(CACHE_NAME).then((cache) => {
                            cache.put(event.request, responseToCache);
                        });
                    }
                    return networkResponse;
                })
                .catch(() => {
                    // 网络也失败：返回离线提示（仅对 HTML 请求）
                    if (event.request.headers.get('accept')?.includes('text/html')) {
                        return new Response(
                            '<!DOCTYPE html><html><head><meta charset="UTF-8">' +
                            '<meta name="viewport" content="width=device-width,initial-scale=1">' +
                            '<title>离线模式</title></head><body style="display:flex;align-items:center;' +
                            'justify-content:center;height:100vh;margin:0;font-family:-apple-system,sans-serif;' +
                            'background:#f7f8fc;color:#667eea;text-align:center;">' +
                            '<div><p style="font-size:64px;margin:0 0 16px">📵</p>' +
                            '<p style="font-size:18px;font-weight:600;margin:0 0 8px">离线模式</p>' +
                            '<p style="font-size:14px;color:#999;margin:0">应用已缓存，但当前页面不可用<br>请连接网络后重试</p></div>' +
                            '</body></html>',
                            { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
                        );
                    }
                    // 非 HTML 请求返回空响应
                    return new Response('', { status: 408, statusText: 'Offline' });
                });
        })
    );
});

/**
 * 后台静默检查更新
 * 如果网络上有更新的资源，自动缓存（下次打开时生效）
 * 不影响当前页面的显示，用户无感知
 */
async function checkForUpdate(request) {
    try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.status === 200) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(request, networkResponse);
            console.log('[SW] 后台更新:', request.url);
        }
    } catch (e) {
        // 网络不可用，忽略（本来就是离线优先）
    }
}

// ================================================================
//  通知页面：告知是否有新版本可用，或处理跳过等待
// ================================================================
self.addEventListener('message', (event) => {
    if (!event.data) return;

    if (event.data.type === 'SKIP_WAITING') {
        // 页面请求新 SW 立即激活（用户点击了"更新"按钮）
        self.skipWaiting();
        return;
    }

    if (event.data.type === 'CHECK_UPDATE') {
        // 页面询问是否有更新
        fetch('./index.html', { cache: 'no-store' })
            .then((resp) => resp.text())
            .then((html) => {
                return caches.open(CACHE_NAME).then((cache) => {
                    return cache.match('./index.html').then((cached) => {
                        if (cached) {
                            return cached.text().then((cachedHtml) => {
                                const hasUpdate = html !== cachedHtml;
                                self.clients.matchAll().then((clients) => {
                                    clients.forEach((client) => {
                                        client.postMessage({ type: 'UPDATE_STATUS', hasUpdate });
                                    });
                                });
                            });
                        }
                    });
                });
            })
            .catch(() => {
                // 离线，无法检查
                self.clients.matchAll().then((clients) => {
                    clients.forEach((client) => {
                        client.postMessage({ type: 'UPDATE_STATUS', offline: true });
                    });
                });
            });
    }
});
