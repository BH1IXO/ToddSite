// 访问统计：进页面上报一次 PV，离开（或切到后台）时上报一次停留时长。
// 另外采集三类阅读行为：read（文章读到 25/50/75/100%）、out（点外链）、leave（离开时的位置）。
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

    // 当前阅读进度：用「已滚过的高度 + 一屏」除以文档总高，正好到底时是 100。
    // 内容比一屏还短的页面会大于 100，clamp 到 0-100，避免报出 130 这种值。
    function readPct() {
      var se = document.scrollingElement || document.documentElement;
      var top = (se && se.scrollTop) || window.pageYOffset || 0;
      var body = document.body, doc = document.documentElement;
      var h = Math.max(body ? body.scrollHeight : 0, doc ? doc.scrollHeight : 0, window.innerHeight || 0);
      if (!(h > 0)) return 0;
      var d = Math.round((top + (window.innerHeight || 0)) / h * 100);
      return d < 0 ? 0 : d > 100 ? 100 : d;
    }

    var isPost = location.pathname.indexOf('/post/') === 0;
    var leaveSent = false;

    function report() {
      try {
        if (sent) return;
        accrue();
        var ms = Math.round(active);
        // 离开位置：只对文章页报，每个可见周期最多一次（pagehide / beforeunload 可能连着触发两次）
        if (isPost && !leaveSent) {
          leaveSent = true;
          send({ k: 'leave', p: location.pathname, d: readPct(), s: ms });
        }
        // 少于 2 秒的不算：多半是误点或跳转，统计进去会把中位数拉垮
        if (ms >= 2000) { sent = true; send({ k: 'stay', p: location.pathname, s: ms }); }
      } catch (e) {}
    }

    document.addEventListener('visibilitychange', function () {
      try {
        if (document.visibilityState === 'hidden') { report(); }
        else { sent = false; leaveSent = false; visibleSince = performance.now ? performance.now() : 0; }
      } catch (e) {}
    });
    // pagehide 比 unload 可靠，iOS Safari 只认这个
    window.addEventListener('pagehide', report);
    window.addEventListener('beforeunload', report);

    // 3. 阅读深度：文章页读到 25/50/75/100% 各报一次。
    // 不监听非文章页，省掉全站每个页面的滚动回调。
    if (isPost) {
      var marks = [25, 50, 75, 100], done = {};
      var ticking = false;
      function checkRead() {
        try {
          ticking = false;
          var d = readPct();
          for (var i = 0; i < marks.length; i++) {
            var m = marks[i];
            if (d >= m && !done[m]) { done[m] = true; send({ k: 'read', p: location.pathname, d: m }); }
          }
        } catch (e) {}
      }
      function onScroll() {
        try {
          if (ticking) return;
          ticking = true;
          if (window.requestAnimationFrame) window.requestAnimationFrame(checkRead);
          else checkRead();
        } catch (e) {}
      }
      window.addEventListener('scroll', onScroll, { passive: true });
      window.addEventListener('resize', onScroll, { passive: true });
      checkRead(); // 短文章一进页面就到 100%，不能只等滚动
    }

    // 4. 外链点击：只记目标域名（不含路径和参数），站内链接不报。
    document.addEventListener('click', function (e) {
      try {
        var el = e.target;
        while (el && el.tagName !== 'A') el = el.parentNode;
        if (!el || !el.href) return;
        var target = new URL(el.href, location.href);
        if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
        if (target.hostname === location.hostname) return;
        send({ k: 'out', p: location.pathname, h: target.hostname });
      } catch (x) {}
    }, true);
  } catch (e) {}
})();
