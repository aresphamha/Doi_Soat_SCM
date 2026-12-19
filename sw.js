/* Người gác cổng web báo cáo SCM.
 * Sau khi đăng nhập, khóa được cất trong IndexedDB của trình duyệt.
 * Mỗi khi trang cần một file (html/js/json), service worker tải bản đã mã hóa
 * từ GitHub Pages rồi mở khóa ngay trong trình duyệt. Không có khóa thì không đọc được gì.
 */
const MAGIC = 'SCMENC1\n';
const DB_NAME = 'scm-web-lock';
const STORE = 'k';
const PLAIN = new Set(['index.html', 'sw.js', 'enc_meta.json', '.nojekyll']);
const TYPES = {
    html: 'text/html; charset=utf-8',
    js: 'application/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    css: 'text/css; charset=utf-8',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    svg: 'image/svg+xml', webp: 'image/webp', gif: 'image/gif'
};
const SCOPE = new URL(self.registration.scope);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function openDb() {
    return new Promise((resolve, reject) => {
        const r = indexedDB.open(DB_NAME, 1);
        r.onupgradeneeded = () => r.result.createObjectStore(STORE);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
    });
}
async function getKey() {
    try {
        const db = await openDb();
        return await new Promise((resolve) => {
            const q = db.transaction(STORE).objectStore(STORE).get('key');
            q.onsuccess = () => resolve(q.result || null);
            q.onerror = () => resolve(null);
        });
    } catch (e) { return null; }
}
async function delKey() {
    try {
        const db = await openDb();
        await new Promise((resolve) => {
            const t = db.transaction(STORE, 'readwrite');
            t.objectStore(STORE).delete('key');
            t.oncomplete = resolve; t.onerror = resolve;
        });
    } catch (e) { /* bỏ qua */ }
}

function isEncrypted(u8) {
    if (u8.length < MAGIC.length + 12) return false;
    for (let i = 0; i < MAGIC.length; i++) if (u8[i] !== MAGIC.charCodeAt(i)) return false;
    return true;
}
async function decrypt(key, u8) {
    const iv = u8.slice(MAGIC.length, MAGIC.length + 12);
    const ct = u8.slice(MAGIC.length + 12);
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
}
function typeOf(rel) {
    const ext = (rel.split('.').pop() || '').toLowerCase();
    return TYPES[ext] || 'application/octet-stream';
}

const LOGOUT_SNIPPET = `
<div id="scmWebLogout" style="position:fixed;left:10px;bottom:10px;z-index:2147483000">
  <button type="button" style="font:600 12px system-ui,sans-serif;padding:6px 10px;border-radius:8px;border:1px solid #8884;background:#fffc;color:#333;cursor:pointer"
    onclick="(function(){var r=indexedDB.open('scm-web-lock',1);r.onupgradeneeded=function(){r.result.createObjectStore('k')};r.onsuccess=function(){var t=r.result.transaction('k','readwrite');t.objectStore('k').delete('key');t.oncomplete=function(){location.reload()};t.onerror=function(){location.reload()}};r.onerror=function(){location.reload()}})()">🔓 Đăng xuất web</button>
</div>`;

async function serveApp(request) {
    const key = await getKey();
    if (key) {
        let resp = null;
        try {
            resp = await fetch(new URL('app.html', SCOPE).href, { cache: 'no-cache' });
        } catch (e) { resp = null; }
        if (resp && resp.ok) {
            const u8 = new Uint8Array(await resp.arrayBuffer());
            try {
                const plain = await decrypt(key, u8);
                let html = new TextDecoder().decode(plain);
                const i = html.lastIndexOf('</body>');
                html = i >= 0 ? html.slice(0, i) + LOGOUT_SNIPPET + html.slice(i) : html + LOGOUT_SNIPPET;
                return new Response(html, { headers: { 'Content-Type': TYPES.html, 'Cache-Control': 'no-store' } });
            } catch (e) {
                await delKey();   // mật khẩu đã đổi -> bắt đăng nhập lại
            }
        }
    }
    return fetch(request);    // trả về trang đăng nhập
}

async function serveEncrypted(request, rel) {
    let resp;
    // Luôn hỏi lại GitHub Pages (no-cache): file không đổi thì dùng lại bản cũ, có bản mới thì lấy ngay -> không phải chờ 10 phút
    try { resp = await fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' }); } catch (e) { return Response.error(); }
    if (!resp.ok) return resp;
    const u8 = new Uint8Array(await resp.arrayBuffer());
    if (!isEncrypted(u8)) {
        return new Response(u8, { status: resp.status, headers: { 'Content-Type': resp.headers.get('Content-Type') || typeOf(rel) } });
    }
    const key = await getKey();
    if (!key) return new Response('Chưa đăng nhập', { status: 401 });
    try {
        const plain = await decrypt(key, u8);
        return new Response(plain, { headers: { 'Content-Type': typeOf(rel), 'Cache-Control': 'no-store' } });
    } catch (e) {
        await delKey();
        return new Response('Mật khẩu web đã thay đổi, vui lòng đăng nhập lại', { status: 401 });
    }
}

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
    const rel = decodeURIComponent(url.pathname.slice(SCOPE.pathname.length));

    if (rel === '' || rel === 'index.html') {
        if (req.mode === 'navigate') event.respondWith(serveApp(req));
        return;
    }
    if (rel === 'app.html' && req.mode === 'navigate') {
        event.respondWith(Response.redirect(SCOPE.href, 302));
        return;
    }
    if (PLAIN.has(rel)) return;
    event.respondWith(serveEncrypted(req, rel));
});
