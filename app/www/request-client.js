// Shared by the management and iPhone/bookmark receiving pages. This token is
// automatic CSRF protection, not a login credential or a saved application key.
const dydlRequestJSON = (() => {
  let tokenRequest = null;
  async function readJSON(response) {
    let data;
    try { data = await response.json(); }
    catch (e) { throw new Error('接口未返回有效数据（HTTP ' + response.status + '）。若从飞牛桌面打开，请刷新飞牛管理页后重新打开应用；也可对比 8866 直连入口。'); }
    if (!data || typeof data !== 'object') throw new Error('接口返回的数据格式不正确，请重新打开应用后重试。');
    return data;
  }
  function check(response, data) {
    if (!response.ok) throw Object.assign(new Error(data.message || data.error || '请求失败（HTTP ' + response.status + '）'), { code: data.code });
    return data;
  }
  function getToken() {
    if (!tokenRequest) {
      const pending = fetch('api/request-token', { cache: 'no-store', mode: 'same-origin' })
        .then(async response => {
          const data = check(response, await readJSON(response));
          if (typeof data.token !== 'string' || !/^[a-f0-9]{64}$/.test(data.token)) throw new Error('页面校验信息无效，请刷新页面重试。');
          return data.token;
        })
        .catch(error => {
          if (tokenRequest === pending) tokenRequest = null;
          throw error;
        });
      tokenRequest = pending;
    }
    return tokenRequest;
  }
  return async function (url, options = {}) {
    const write = !['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase());
    if (!write) {
      const response = await fetch(url, { ...options, mode: 'same-origin' });
      return check(response, await readJSON(response));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const pending = getToken();
      const token = await pending;
      const headers = new Headers(options.headers);
      headers.set('X-Dydl-Request-Token', token);
      // Never transmit a page token to a different origin, including redirects.
      const response = await fetch(url, { ...options, headers, mode: 'same-origin' });
      const data = await readJSON(response);
      if (attempt === 0 && response.status === 403 && data.code === 'CGI_TOKEN_INVALID') {
        // This rejection precedes every mutation, so precisely one retry is safe.
        // Do not discard a newer token already fetched by a concurrent request.
        if (tokenRequest === pending) tokenRequest = null;
        continue;
      }
      return check(response, data);
    }
  };
})();
