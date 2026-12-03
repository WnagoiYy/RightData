export function normalizeSavePrefix(value:string){
  const prefix=value.trim();
  return prefix&&!prefix.endsWith('-')?prefix+'-':prefix;
}

export function defaultSavePrefix(userName:string){
  const name=userName.trim(),dash=name.indexOf('-');
  return normalizeSavePrefix(dash<0?name:name.slice(dash+1));
}

export function prefixSqlDescription(description:string,prefix:string){
  const name=description.trim(),normalized=normalizeSavePrefix(prefix);
  if(name.startsWith('SKILL-'))return name;
  return normalized&&!name.startsWith(normalized)?normalized+name:name;
}
