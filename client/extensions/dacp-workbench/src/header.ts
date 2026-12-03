export function compactHeader(doc:Document){
  if(doc.getElementById('dplus-header-style'))return;
  const style=doc.createElement('style');style.id='dplus-header-style';
  style.textContent='.dplus-dev-header-hidden .top-title{display:none!important}.dplus-dev-header-hidden .dataex-layout.container{height:100%!important}';
  doc.head.append(style);
  let header:Element|null=null;
  const observer=new MutationObserver(sync);
  function sync(){
    const next=doc.querySelector('.top-title');
    if(next&&next!==header){header=next;observer.disconnect();observer.observe(header,{childList:true,characterData:true,subtree:true,attributes:true,attributeFilter:['class']});}
    const active=header?.querySelector('.elx-navbar-console-content > ul > li.active > .nav-title .nav-name')?.textContent?.trim();
    const hidden=active==='数据开发';
    if(doc.documentElement.classList.contains('dplus-dev-header-hidden')!==hidden){doc.documentElement.classList.toggle('dplus-dev-header-hidden',hidden);doc.defaultView?.dispatchEvent(new Event('resize'));}
  }
  observer.observe(doc.body,{childList:true,subtree:true});sync();
}
