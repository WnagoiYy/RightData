/** Keep the native menu parameter in this tab's URL; DACP restores it on reload. */
export function syncMenuRoute(doc:Document){
  const win=doc.defaultView;if(!win)return;
  let attempts=0;
  const attach=()=>{
    const vm=(doc.querySelector('.app') as unknown as {__vue__?:Record<string,any>}|null)?.__vue__;
    if(!vm?.$watch){if(++attempts<120)win.setTimeout(attach,250);return;}
    vm.$watch(()=>vm.menuActive,(menu:unknown)=>{
      if(typeof menu!=='string'||!menu||!vm.menuObj?.[menu])return;
      const url=new URL(win.location.href);
      if(url.searchParams.get('menuActive')===menu)return;
      url.searchParams.set('menuActive',menu);
      win.history.replaceState(win.history.state,'',url.href);
    },{immediate:true});
  };
  attach();
}
