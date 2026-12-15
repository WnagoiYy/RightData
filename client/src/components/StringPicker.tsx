import { DatePicker, TimePicker } from 'antd';
import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat';

dayjs.extend(customParseFormat);

const formats = { date: 'YYYY-MM-DD', month: 'YYYY-MM', time: 'HH:mm' };

type StringPickerProps = {
  type: keyof typeof formats;
  value?: string;
  onChange?: (value: string) => void;
  id?: string;
  'aria-label'?: string;
  style?: React.CSSProperties;
};

// 表单与接口使用本地日期或时间字符串，避免通过 UTC 转换引入日期偏移。
export function StringPicker({ type, value, onChange, ...props }: StringPickerProps) {
  const format = formats[type];
  const parsed = value ? dayjs(value, format, true) : null;
  const commit = (text: string) => {
    if (text !== (value ?? '')) onChange?.(text);
  };
  const common = {
    ...props,
    format,
    value: parsed?.isValid() ? parsed : null,
    onChange: (next: dayjs.Dayjs | null) => commit(next?.format(format) ?? ''),
    // 手输后直接点运行时，先提交输入值，避免等到日历关闭才更新账期。
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      if (!(event.target instanceof HTMLInputElement)) return;
      const text = event.target.value;
      if (text === '' || dayjs(text, format, true).isValid()) commit(text);
    },
  };
  if (type === 'time') return <TimePicker {...common} needConfirm={false} />;
  return <DatePicker {...common} picker={type} />;
}
