// 页面浏览量显示：右下角浮动小标签 + 文章页标题下方。
// 只调公开接口 /api/pv 拿一个数字，不涉及任何访客信息。
(function () {
  try {
    // 不做 webdriver 拦截：这里只是展示一个公开的浏览量数字，
    // 拦自动化浏览器会让预渲染服务、企业内网浏览器也看不到数字，得不偿失。
    if (!window.fetch) return;

    // 后台页面不显示（admin / stats / review / login）
    var pth = location.pathname;
    if (/^\/(admin|stats|review|login)/.test(pth)) return;

    function fmt(n) {
      if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
      if (n >= 10000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
      return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }

    // 页面路径归一：去掉 .html 后缀、去掉尾部斜杠，和服务端 normPath 对齐
    var p = pth.replace(/\.html$/, '').replace(/\/+$/, '') || '/';

    // 眼睛图标（内联 SVG，不依赖字体，不会被审查成图片）
    var EYE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';

    function paint(n) {
      if (!n || n <= 0) return; // 0 次就不显示，避免新页面挂个「👁 0」很难看

      // ---- 1) 右下角浮动标签 ----
      // 注意：bottom 必须避开主题切换按钮（.theme-fab 在 right:16px / bottom:16px），
      // 否则会被压在下面看不见。抬到 76px，正好在主题按钮上方错开。
      var tag = document.createElement('div');
      tag.id = 'pv-tag';
      tag.innerHTML = EYE + '<span>' + fmt(n) + '</span>';
      tag.title = '本页累计浏览量';
      tag.style.cssText = [
        'position:fixed', 'right:16px', 'bottom:76px', 'z-index:50',
        'display:inline-flex', 'align-items:center', 'gap:5px',
        'padding:5px 11px', 'border-radius:999px',
        'background:rgba(0,0,0,.55)', 'color:#fff',
        'font:500 12.5px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
        'backdrop-filter:blur(6px)', '-webkit-backdrop-filter:blur(6px)',
        'pointer-events:none', 'opacity:.82',
        'letter-spacing:.2px', 'user-select:none'
      ].join(';');
      document.body.appendChild(tag);

      // ---- 2) 文章页标题下方 ----
      var art = document.querySelector('article#post h1');
      if (art) {
        var meta = document.createElement('p');
        meta.id = 'pv-inline';
        meta.innerHTML = EYE + '<span>' + fmt(n) + ' 次浏览</span>';
        meta.style.cssText = [
          'display:inline-flex', 'align-items:center', 'gap:5px',
          'margin:2px 0 14px', 'font-size:13px', 'opacity:.55',
          'font-weight:500', 'letter-spacing:.2px'
        ].join(';');
        art.parentNode.insertBefore(meta, art.nextSibling);
      }
    }

    fetch('/api/pv?p=' + encodeURIComponent(p), { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && typeof d.n === 'number') paint(d.n); })
      .catch(function () {});
  } catch (e) {}
})();
