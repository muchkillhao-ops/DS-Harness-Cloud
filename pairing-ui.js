'use strict';
const $ = (id) => document.getElementById(id);

(async () => {
  const submit = $('submit');
  const cancel = $('cancel');
  const code = $('code');
  const name = $('name');
  const origin = $('origin');
  const error = $('error');

  try {
    const info = await window.dshPairing.info();
    name.value = info.deviceName || '';
    origin.value = info.publicOrigin || info.lanOrigin || '';
    $('reason').textContent = info.reason || '';
    $('foot').textContent = `客户端 v${info.appVersion || '?'} · ${info.platform || ''}`;
    if (info.pairedName) {
      name.placeholder = `当前已配对：${info.pairedName}`;
    }
  } catch {}

  const setBusy = (busy) => {
    submit.disabled = busy;
    cancel.disabled = busy;
    code.disabled = busy;
    name.disabled = busy;
    origin.disabled = busy;
  };

  const extractTokenLogin = (text) => {
    try {
      const u = new URL(text);
      if (u.searchParams.getAll('token').length === 1 && u.searchParams.get('token')) {
        return { origin: u.origin, loginUrl: u.href, token: u.searchParams.get('token') };
      }
    } catch {}
    return null;
  };

  const doSubmit = async () => {
    const value = code.value.trim();
    const host = origin.value.trim();
    const fromOrigin = extractTokenLogin(host);
    const fromCode = extractTokenLogin(value);
    const tokenLogin = fromOrigin || fromCode;
    if (!tokenLogin && !host) {
      error.textContent = '请填写终端地址（公网或局域网），或粘贴 ?token= 登录链接';
      origin.focus();
      return;
    }
    if (!tokenLogin && !value) {
      error.textContent = '请输入配对码';
      code.focus();
      return;
    }
    error.textContent = '';
    setBusy(true);
    try {
      await window.dshPairing.submit(value, name.value.trim(), tokenLogin ? tokenLogin.origin : host,
        tokenLogin ? tokenLogin.loginUrl : '');
    } catch (e) {
      const message = String((e && e.message) || e).replace(/^Error invoking remote method '[^']+':\s*/, '');
      error.textContent = message || '配对失败';
      setBusy(false);
      code.focus();
      code.select();
    }
  };

  origin.addEventListener('paste', () => {
    // 粘贴完整 ?token= 登录链接时保留原链接，提交时自动免配对码签发设备令牌。
  });
  submit.addEventListener('click', doSubmit);
  code.addEventListener('keydown', (event) => { if (event.key === 'Enter') doSubmit(); });
  cancel.addEventListener('click', () => { window.dshPairing.cancel(); });
  code.focus();
})();
