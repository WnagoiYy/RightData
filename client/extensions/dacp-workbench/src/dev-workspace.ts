type NativeVm = Record<string, any>;
type VueElement = Element & {__vue__?: NativeVm};

/** Reuse DACP's authorized menu records and its own route/cache handling. */
export function enhanceDevelopment(doc:Document){
  const win=doc.defaultView;if(!win)return;
  const initialMenu=new URL(win.location.href).searchParams.get('menuActive');
  let attempts=0,initial=true;
  const attach=()=>{
    const app=(doc.querySelector('.app') as VueElement|null)?.__vue__;
    if(!app?.$watch){if(++attempts<120)win.setTimeout(attach,250);return;}
    const merge=()=>{
      const parent=app.menuData?.find((m:NativeVm)=>m.modelcode==='data-dev');
      if(!parent)return;
      const children=['model-dev','proc-dev'].map(id=>app.menuObj?.[id]).filter(m=>
        m&&m.parentcode==='data-dev'&&m.hasright!=='0'&&(!app.judgeTeamMenu||app.judgeTeamMenu(m)));
      if(!children.length)return;
      parent.sidebarType=null;
      if(parent.children.length!==children.length||parent.children.some((m:NativeVm,i:number)=>m!==children[i]))parent.children=children;
      if(app.menuActive==='data-dev'){
        let current:string|undefined;
        try{current=((doc.querySelector<HTMLIFrameElement>('#data-dev')?.contentDocument?.querySelector('#main') as VueElement|null)?.__vue__)?.menu?.extendConf?.menuActive;}catch{/* The legacy iframe may still be loading. */}
        const target=children.find(m=>m.modelcode===(initial?initialMenu:current))||children.find(m=>m.modelcode===current)||children[0];
        app.menuActive=target.modelcode;app.menuChange(target);
      }
      if(children.some(m=>m.modelcode===app.menuActive))parent.open=true;
      initial=false;
    };
    app.$watch(()=>app.menuData,merge,{immediate:true});
    app.$watch(()=>app.menuActive,merge);
  };
  attach();

  const frames=new WeakSet<HTMLIFrameElement>();
  const documents=new WeakSet<Document>();
  const inspect=()=>{
    const frame=doc.querySelector<HTMLIFrameElement>('iframe#proc-dev');
    if(!frame)return;
    const loaded=()=>{
      let page:Document|null;
      try{page=frame.contentDocument;if(!page||!frame.contentWindow?.location.pathname.startsWith('/dacp/dataps/devops/proc'))return;}catch{return;}
      if(documents.has(page))return;documents.add(page);
      enhanceOwnerFilter(page);
    };
    if(!frames.has(frame)){frames.add(frame);frame.addEventListener('load',loaded);}
    loaded();
  };
  new MutationObserver(inspect).observe(doc.body,{childList:true,subtree:true});inspect();
}

function enhanceOwnerFilter(doc:Document){
  const win=doc.defaultView;if(!win)return;
  let attempts=0;
  const attach=()=>{
    const input=doc.querySelector<HTMLInputElement>('input[placeholder="负责人"]');
    const select=input?.closest('.el-select') as VueElement|null;
    const vm=select?.__vue__;
    if(!select||!vm?.$watch){if(++attempts<120)win.setTimeout(attach,250);return;}
    select.classList.add('dplus-owner-select');
    select.closest('.el-form-item')?.classList.add('dplus-owner-field');
    const style=doc.createElement('style');
    style.textContent=`
      .dplus-owner-field{width:220px!important}
      .dplus-owner-field .el-form-item__content,.dplus-owner-select{width:220px!important;max-width:100%}
      [data-dplus-owner-dropdown]{width:340px!important;min-width:220px!important;max-width:calc(100vw - 24px)}
      [data-dplus-owner-dropdown] .el-select-dropdown__item{height:auto;min-height:30px;line-height:20px;padding-top:6px;padding-bottom:6px;white-space:normal;overflow-wrap:anywhere;text-overflow:clip}
      [data-dplus-owner-dropdown] .el-select-dropdown__item>span{white-space:normal;text-overflow:clip}
    `;
    doc.head.append(style);
    const prepare=(focus:boolean)=>vm.$nextTick(()=>{
      const popup=vm.$refs.popper?.$el as HTMLElement|undefined;
      // Vue rewrites the popper class while filtering; a data attribute survives that render.
      popup?.setAttribute('data-dplus-owner-dropdown','');
      const search=popup?.querySelector<HTMLInputElement>('.el-select-dropdown__search input');
      if(search){search.placeholder='输入姓名或账号筛选';search.setAttribute('aria-label','筛选负责人');if(focus){search.focus();search.select();}}
    });
    vm.$watch(()=>vm.visible,(visible:boolean)=>{if(visible)prepare(true);});
    prepare(false);
  };
  attach();
}
