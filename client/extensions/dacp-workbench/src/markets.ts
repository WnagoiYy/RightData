export const markets = [
  {value:'VERTICA_MKT_9Z999_1', label:'省公司集市-省公司1'},
  {value:'VERTICA_MKT_GZ999_2', label:'省公司集市-省公司2'},
  {value:'VERTICA_MKT_999', label:'省公司集市-省公司'},
] as const;

export function marketRoutes(context:{dsName:string; env:string}): {dsName:string; env:string}[] {
  if (!markets.some(m=>m.value===context.dsName) || !['prod','dev'].includes(context.env)) return [context];
  const other=context.env==='prod'?'dev':'prod';
  const names=[context.dsName,...markets.map(m=>m.value).filter(name=>name!==context.dsName)];
  return names.flatMap(dsName=>[{dsName,env:context.env},{dsName,env:other}]);
}
