// 访问统计：每次打开页面上报一次 PV（只给后台看）。只报路径和来源域名，不报完整来源网址。
(function(){
  try{
    if(navigator.webdriver||!window.fetch)return;
    var r=document.referrer||'';
    if(r){try{var u=new URL(r);r=u.host===location.host?'=':u.hostname}catch(e){r=''}}
    fetch('/api/track',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({p:location.pathname,r:r}),keepalive:true,credentials:'same-origin'}).catch(function(){});
  }catch(e){}
})();
