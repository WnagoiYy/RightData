import {compactHeader} from '../src/header';
import {syncMenuRoute} from '../src/menu-route';
import {enhanceDevelopment} from '../src/dev-workspace';
export default defineUnlistedScript(()=>{
  if(location.origin==='http://135.10.141.31:9000'&&location.pathname==='/dacp/console/frame'){
    compactHeader(document);enhanceDevelopment(document);syncMenuRoute(document);
  }
});
