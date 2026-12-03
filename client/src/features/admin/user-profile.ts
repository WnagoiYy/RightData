import type { User, UserProfile } from '../../lib/api';

export const profileGroups: { key: string; label: string; fields: { key: keyof UserProfile; label: string; max: number }[] }[] = [
  { key: 'basic', label: '基本资料', fields: [
    { key: 'displayName', label: '姓名', max: 100 }, { key: 'phone', label: '手机号', max: 32 }, { key: 'email', label: '邮箱', max: 254 },
  ] },
  { key: 'organization', label: '组织', fields: [
    { key: 'company', label: '公司', max: 128 }, { key: 'department', label: '部门', max: 128 },
    { key: 'section', label: '科室/组', max: 260 }, { key: 'position', label: '岗位', max: 128 },
  ] },
];
export const profileKeys = profileGroups.flatMap(group => group.fields.map(field => field.key));
export function profileValues(user: User): Record<string, unknown> {
  return { ...Object.fromEntries(profileKeys.map(key => [key, user[key] ?? ''])), username: user.username, roleIds: user.roleIds ?? [], disabled: user.disabled };
}
export function userPatch(original: User, values: Record<string, unknown>, allowAuthorization: boolean) {
  const before = profileValues(original);
  const keys: string[] = [...profileKeys, ...(allowAuthorization ? ['roleIds', 'disabled'] : [])];
  return Object.fromEntries(keys.filter(key => values[key] !== undefined && JSON.stringify(before[key]) !== JSON.stringify(values[key])).map(key => [key, values[key]]));
}
