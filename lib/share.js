'use strict';
// 文章底部分享区：复制链接、微博、X；支持系统分享面板的设备（多为手机）优先走系统面板。
// 服务端直出 HTML（链接都是真实 href，没有 JS 也能点），前端脚本只负责增强。无第三方依赖。
const { esc, abs, SITE_NAME } = require('./seo');

const weiboUrl = (url, title) => 'https://service.weibo.com/share/share.php?url=' + encodeURIComponent(url) + '&title=' + encodeURIComponent(title);
const xUrl = (url, title) => 'https://twitter.com/intent/tweet?url=' + encodeURIComponent(url) + '&text=' + encodeURIComponent(title);

// post: { id, title }
function shareHtml(post) {
  const url = abs('/post/' + post.id), title = post.title + ' · ' + SITE_NAME;
  return `<section class='share' id='share' data-url='${esc(url)}' data-title='${esc(title)}' aria-label='分享'>` +
    `<span class='share-k'>分享</span>` +
    `<button type='button' class='share-b' id='share-copy'>复制链接</button>` +
    `<a class='share-b' id='share-weibo' href='${esc(weiboUrl(url, title))}' target='_blank' rel='noopener noreferrer'>微博</a>` +
    `<a class='share-b' id='share-x' href='${esc(xUrl(url, title))}' target='_blank' rel='noopener noreferrer'>X</a>` +
    `<span class='share-m' id='share-msg' role='status' aria-live='polite'></span></section>`;
}

const shareCss = `.share{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:48px;padding-top:20px;border-top:1px solid var(--line);font-size:14px;line-height:1.4}.share-k{font-family:var(--mono);font-size:12px;letter-spacing:.08em;color:var(--mute);margin-right:4px}.share-b{font:inherit;font-size:14px;cursor:pointer;color:var(--fg);background:transparent;border:1px solid var(--line);border-radius:4px;padding:0 16px;min-height:44px;display:inline-flex;align-items:center;text-decoration:none}.share-b:hover{border-color:var(--fg)}.share-m{font-size:13px;color:var(--mute)}@media (max-width:480px){.share{margin-top:36px}}`;

// 前端增强：移动端（触屏且支持 navigator.share）优先调起系统分享面板；用户取消不回退；
// 其余情况复制链接（优先 clipboard API，失败回退 execCommand），复制后提示“已复制”
const shareJs = `(function(){var box=document.getElementById('share');if(!box)return;var url=box.getAttribute('data-url'),title=box.getAttribute('data-title'),msg=document.getElementById('share-msg'),timer;
function say(t){msg.textContent=t;clearTimeout(timer);timer=setTimeout(function(){msg.textContent=''},2400)}
function fallback(){var ta=document.createElement('textarea');ta.value=url;ta.setAttribute('readonly','');ta.style.cssText='position:fixed;left:-9999px;top:0;opacity:0';document.body.appendChild(ta);ta.select();ta.setSelectionRange(0,ta.value.length);var ok=false;try{ok=document.execCommand('copy')}catch(e){}document.body.removeChild(ta);return ok}
function copy(){var done=function(){say('已复制')},fail=function(){say(fallback()?'已复制':'复制失败，请长按地址栏手动复制')};if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(url).then(done,function(){fallback()?done():fail()})}else{fallback()?done():fail()}}
var touch=window.matchMedia&&window.matchMedia('(pointer:coarse)').matches,canShare=typeof navigator.share==='function'&&touch;
function nativeShare(){navigator.share({title:title,url:url}).catch(function(e){if(e&&e.name==='AbortError')return;copy()})}
document.getElementById('share-copy').addEventListener('click',copy);
if(canShare){['share-weibo','share-x'].forEach(function(id){var a=document.getElementById(id);if(a)a.addEventListener('click',function(ev){ev.preventDefault();nativeShare()})})}
})();`;

module.exports = { shareHtml, shareCss, shareJs, weiboUrl, xUrl };
