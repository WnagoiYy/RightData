import {readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
const root=new URL('../.output/edge-mv3/',import.meta.url);
let count=0;
async function check(dir){
  for(const entry of await readdir(dir,{withFileTypes:true})){
    const path=join(dir,entry.name);
    if(entry.isDirectory())await check(path);
    else if(entry.name.endsWith('.js')){
      const bytes=await readFile(path);
      new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if(bytes.some(b=>b===0||b>127))throw new Error(`Extension JavaScript must be ASCII without NUL: ${path}`);
      count++;
    }
  }
}
await check((await import('node:url')).fileURLToPath(root));
if(count<3)throw new Error('Missing extension entrypoints');
console.log(`Edge encoding validated: ${count} JavaScript files`);
