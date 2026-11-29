// 访问统计：进页面上报一次 PV，离开（或切到后台）时上报一次停留时长。只给后台看。
// 只报路径和来源域名，不报完整来源网址。IP 和归属地由服务端自己取，前端不需要也不该碰。
(function () {
  try {
    if (navigator.webdriver || !window.fetch) return;
    var r = document.referrer || '';
    if (r) { try { var u = new URL(r); r = u.host === location.host ? '=' : u.hostname; } catch (e) { r = ''; } }

    function send(body) {
      try {
        fetch('/api/track', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          keepalive: true,
          credentials: 'same-origin'
        }).catch(function () {});
      } catch (e) {}
    }

    // 1. PV
    send({ p: location.pathname, r: r });

    // 2. 停留时长
    // 用 performance.now() 而不是 Date.now()：手机息屏/系统休眠时 performance.now 会停走，
    // 不会把「手机揣兜里两小时」算成两小时停留。
    var t0 = performance.now ? performance.now() : 0;
    var sent = false;
    var active = 0;          // 页面可见期间的累计毫秒
    var visibleSince = document.visibilityState === 'hidden' ? 0 : t0;

    function accrue() {
      if (visibleSince && performance.now) { active += performance.now() - visibleSince; visibleSince = 0; }
    }

    function report() {
      if (sent) return;
      accrue();
      var ms = Math.round(active);
      // 少于 2 秒的不算：多半是误点或跳转，统计进去会把中位数拉垮
      if (ms >= 2000) { sent = true; send({ k: 'stay', p: location.pathname, s: ms }); }
    }

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') { report(); }
      else { sent = false; visibleSince = performance.now ? performance.now() : 0; }
    });
    // pagehide 比 unload 可靠，iOS Safari 只认这个
    window.addEventListener('pagehide', report);
    window.addEventListener('beforeunload', report);
  } catch (e) {}
})();
