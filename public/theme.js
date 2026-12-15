(function(){
var K='lt-palette',M='lt-mode';
var P=[['mono','极简黑白','#111111'],['ocean','海洋','#0A6CBF'],['forest','森林','#2F7D4F'],['sunset','日落','#E4572E'],['violet','紫罗兰','#6B3FD4'],['paper','纸本','#8A5A2B']];
var r=document.documentElement,mq=window.matchMedia('(prefers-color-scheme: dark)');
// 读 localStorage：没记录就返回 null，表示「没选过」，交给 theme.css 基础层（暖色）当默认
function get(k){try{return localStorage.getItem(k)}catch(e){return null}}
function set(k,v){try{localStorage.setItem(k,v)}catch(e){}}
var rawPal=get(K),rawM=get(M);
var pal=rawPal&&P.some(function(x){return x[0]===rawPal})?rawPal:null;   // 没选过 = null
var md=(rawM==='dark'||rawM==='light'||rawM==='system')?rawM:null;        // 没选过 = null
// 只有用户手动选过才往 <html> 写属性；什么都没选时保持干净，让暖色基础层生效。
// 选了皮肤或模式才写 data-mode，因为 data-palette 变体的选择器都要求同时有 data-mode。
function apply(){
  var mode=(md==='light'||md==='dark')?md:(mq.matches?'dark':'light');
  if(pal)r.setAttribute('data-palette',pal);else r.removeAttribute('data-palette');
  if(pal||md)r.setAttribute('data-mode',mode);else r.removeAttribute('data-mode');
  if(md==='light'||md==='dark')r.setAttribute('data-theme',md);else r.removeAttribute('data-theme');
}
apply();
if(mq.addEventListener)mq.addEventListener('change',function(){if(md==='system')apply()});
function build(){
// 1215 主人要求隐藏主题入口，代码保留备用：把 if(false) 改成 if(true) 即恢复
if (false) {
var box=document.createElement('div');box.className='theme-fab';
var b=document.createElement('button');b.type='button';b.className='tf-btn';b.textContent='主题';b.setAttribute('aria-expanded','false');
var pn=document.createElement('div');pn.className='tf-panel';pn.hidden=true;
function draw(){pn.textContent='';
P.forEach(function(x){var o=document.createElement('button');o.type='button';o.className='tf-opt'+(x[0]===pal?' on':'');var d=document.createElement('i');d.style.background=x[2];o.appendChild(d);o.appendChild(document.createTextNode(x[1]));o.onclick=function(){pal=x[0];set(K,pal);apply();draw()};pn.appendChild(o)});
var row=document.createElement('div');row.className='tf-row';
[['system','跟随系统'],['light','浅色'],['dark','深色']].forEach(function(m){var o=document.createElement('button');o.type='button';o.className='tf-opt'+(m[0]===md?' on':'');o.textContent=m[1];o.onclick=function(){md=m[0];set(M,md);apply();draw()};row.appendChild(o)});
pn.appendChild(row)}
draw();
b.onclick=function(){pn.hidden=!pn.hidden;b.setAttribute('aria-expanded',String(!pn.hidden))};
box.appendChild(pn);box.appendChild(b);document.body.appendChild(box)
}
}
if(document.body)build();else document.addEventListener('DOMContentLoaded',build);
})();
