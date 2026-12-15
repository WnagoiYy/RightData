import { Segmented } from 'antd';

type Scope = 'local' | 'cloud';
export function TaskLocation({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: Scope;
  onChange: (value: Scope) => void;
  disabled?: boolean;
}) {
  return (
    <Segmented<Scope>
      className="task-location"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={onChange}
      options={[
        { value: 'local', label: '本机' },
        { value: 'cloud', label: '云端' },
      ]}
    />
  );
}
