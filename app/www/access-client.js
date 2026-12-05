'use strict';
// Access key and CSRF token live only in memory; the session is HttpOnly.
let accessCSRF = '', accessPromise = null, accessCookieTransport = false;
async function ensureAccess() {
  if (accessPromise) return accessPromise;
  accessPromise = (async () => {
    const response = await fetch('api/auth/session', { cache: 'no-store' });
    if (response.ok) {
      const data = await response.json(); accessCSRF = data.csrf; accessCookieTransport = data.cookieTransport;
      return;
    }
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'accessHeading');
    dialog.innerHTML = `<form id="accessForm"><h2 id="accessHeading">登录抖音下载</h2>
      <p>本应用使用独立访问密钥，飞牛登录不会替代此校验。请向 NAS 管理员获取应用私有目录中的 <code>access-key.txt</code>（通常在 <code>/var/apps/DouyinDL/var/</code>）；管理员也可设置 DOUYINDL_ACCESS_KEY。</p>
      <p>建议从 NAS 的 HTTPS 应用入口访问。不要把密钥放进网址、书签或快捷指令中。</p>
      <label for="accessKey">应用访问密钥</label><input id="accessKey" type="password" autocomplete="current-password" required>
      <p id="accessError" role="status"></p><button class="btn" type="submit">登录</button></form>`;
    document.body.append(dialog); dialog.addEventListener('cancel', e => e.preventDefault()); dialog.showModal();
    await new Promise(resolve => {
      dialog.querySelector('form').onsubmit = async e => {
        e.preventDefault();
        const input = dialog.querySelector('input'), key = input.value; input.value = '';
        const button = dialog.querySelector('button'); button.disabled = true;
        try {
          const login = await fetch('api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }), cache: 'no-store' });
          const data = await login.json();
          if (!login.ok) throw new Error(data.error || '登录失败');
          accessCSRF = data.csrf;
          const verification = await fetch('api/auth/session', { cache: 'no-store' });
          if (!verification.ok) throw new Error('浏览器未保存应用会话，请检查 HTTPS 入口和 Cookie 设置');
          const session = await verification.json();
          accessCookieTransport = session.cookieTransport;
          dialog.close(); dialog.remove(); resolve();
        } catch (error) { dialog.querySelector('#accessError').textContent = error.message || '连接失败，请重试'; }
        finally { button.disabled = false; }
      };
    });
  })().catch(error => { accessPromise = null; throw error; });
  return accessPromise;
}
async function apiFetch(url, options = {}, retried = false) {
  await ensureAccess();
  const generation = accessPromise;
  const headers = new Headers(options.headers || {});
  if (!['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase())) headers.set('X-Dydl-Csrf', accessCSRF);
  const response = await fetch(url, { ...options, headers, cache: 'no-store' });
  if (response.status === 401 && !retried) {
    if (accessPromise === generation) accessPromise = null;
    await ensureAccess();
    return apiFetch(url, options, true);
  }
  return response;
}
