import shellCss from './shell.css?inline';
import {compactHeader} from './header';

interface OpenTab {name:string;title:string}

/** SQL lives in a same-origin cached iframe; keep outer navigation in its owner document. */
export function mountShell(selectTab:(name:string)=>void,closeTab:(name:string)=>void,renameTab:(name:string,title:string)=>void,addTab:()=>void){
  const noop={update:(_tabs:OpenTab[],_active:string)=>{},dispose:()=>{}};
  if(window.parent===window)return noop;
  let doc:Document;
  try{doc=window.parent.document;}catch{return noop;}
  compactHeader(doc);
  const header=doc.querySelector<HTMLElement>('.top-title'),sidebar=doc.querySelector<HTMLElement>('#sidebar'),frame=window.frameElement as HTMLElement|null;
  const menu=sidebar?.querySelector<HTMLElement>('.outer-menu > ul');
  if(!header||!sidebar||!menu||!frame)return noop;
  const style=doc.createElement('style');style.textContent=shellCss;doc.head.append(style);
  const list=doc.createElement('nav');list.className='dplus-open-tabs';list.setAttribute('aria-label','打开的 SQL 页签');sidebar.append(list);
  const footer=doc.createElement('div');footer.className='dplus-open-footer';
  const add=doc.createElement('button');add.type='button';add.className='dplus-new-query';add.setAttribute('aria-label','新建查询');
  const plus=doc.createElement('span');plus.textContent='+';plus.setAttribute('aria-hidden','true');
  add.append(plus,doc.createTextNode('新建查询'));add.addEventListener('click',addTab);footer.append(add);sidebar.append(footer);
  let signature='',lastActive='';
  const sync=()=>{
    const visible=window.parent.getComputedStyle(frame).visibility!=='hidden'&&frame.getBoundingClientRect().height>0;
    doc.documentElement.classList.toggle('dplus-sql-tabs',visible&&sidebar.classList.contains('outerActive'));
    const menuHeight=`${Math.ceil(menu.getBoundingClientRect().height)}px`;
    if(sidebar.style.getPropertyValue('--dp-menu-height')!==menuHeight)sidebar.style.setProperty('--dp-menu-height',menuHeight);
  };
  const observer=new MutationObserver(sync);
  observer.observe(frame,{attributes:true,attributeFilter:['style','class']});
  observer.observe(sidebar,{attributes:true,attributeFilter:['class']});
  const resize=new ResizeObserver(sync);resize.observe(menu);resize.observe(sidebar);
  sync();
  return {
    update(tabs:OpenTab[],active:string){
      const next=JSON.stringify(tabs.map(t=>[t.name,t.title]));
      if(next!==signature){
        signature=next;const scrollTop=list.scrollTop;list.replaceChildren();
        for(const tab of tabs){
          const row=doc.createElement('div');row.className='dplus-open-row';
          const b=doc.createElement('button');b.type='button';b.dataset.tabName=tab.name;b.textContent=tab.title;b.title=tab.title;
          const close=doc.createElement('button');close.type='button';close.className='dplus-tab-close';close.textContent='×';close.title='关闭 '+tab.title;close.setAttribute('aria-label',close.title);
          b.addEventListener('click',()=>selectTab(tab.name));
          b.addEventListener('dblclick',()=>{
            const input=doc.createElement('input');input.className='dplus-tab-rename';input.value=tab.title;input.maxLength=160;input.setAttribute('aria-label','SQL 页签名称');
            let done=false;const finish=(save:boolean)=>{if(done)return;done=true;const title=input.value.trim();input.replaceWith(b);if(save&&title&&title!==tab.title)renameTab(tab.name,title);};
            input.addEventListener('keydown',e=>{e.stopPropagation();if(e.key==='Enter'){e.preventDefault();finish(true);}else if(e.key==='Escape'){e.preventDefault();finish(false);}});
            input.addEventListener('blur',()=>finish(true));b.replaceWith(input);input.focus();input.select();
          });
          close.addEventListener('click',()=>closeTab(tab.name));row.append(b,close);list.append(row);
        }
        list.scrollTop=scrollTop;
      }
      for(const b of list.querySelectorAll<HTMLButtonElement>('button[data-tab-name]')){
        const current=b.dataset.tabName===active;b.classList.toggle('is-active',current);
        if(current)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
        if(current&&lastActive!==active)b.scrollIntoView({block:'nearest'});
      }
      lastActive=active;sync();
    },
    dispose(){observer.disconnect();resize.disconnect();list.remove();footer.remove();style.remove();sidebar.style.removeProperty('--dp-menu-height');doc.documentElement.classList.remove('dplus-sql-tabs');window.parent.dispatchEvent(new Event('resize'));},
  };
}
