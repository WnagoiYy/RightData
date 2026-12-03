import {injectPage} from '../src/page-injection';
export default defineContentScript({
  matches:['http://135.10.141.31/dacp/console/frame*'],
  runAt:'document_idle',
  async main(){
    if(location.origin==='http://135.10.141.31:9000'&&location.pathname==='/dacp/console/frame')await injectPage();
  },
});
