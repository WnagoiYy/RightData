import dayjs, { type Dayjs } from 'dayjs';

export type Step = { id: string; title: string; done: boolean };
export type Todo = {
  id: string;
  title: string;
  note: string;
  list: string;
  due: string;
  priority: number;
  done: boolean;
  remind: boolean;
  repeat: '' | 'day' | 'week' | 'month' | 'year';
  steps: Step[];
  file: string;
};
export type Board = { version: number; lists: { id: string; name: string; color: string }[]; tasks: Todo[] };
export const stamp = 'YYYY-MM-DD HH:mm';
export const uid = () => crypto.randomUUID();
export const endpoint = '/api/v1/collaboration/todos';
export function quickTodo(text: string, view: string, now = dayjs()): Todo {
  let title = text.trim();
  let date: Dayjs | undefined;
  const match = title.match(
    /^(今天|明天|后天)?\s*(?:(上午|下午|晚上|中午|早上)?\s*(\d{1,2})(?:[:：](\d{2})|点(半|\d{1,2}分?)?))?\s*(.+)$/,
  );
  let remind = false;
  if (match && (match[1] || match[3])) {
    let h = Number(match[3] ?? 18);
    const m = match[5] === '半' ? 30 : Number(match[4] ?? match[5]?.replace('分', '') ?? 0);
    if (['下午', '晚上', '中午'].includes(match[2]) && h < 12) h += 12;
    if (match[2] === '上午' && h === 12) h = 0;
    if (h < 24 && m < 60 && match[6].trim()) {
      date = now
        .add(match[1] === '明天' ? 1 : match[1] === '后天' ? 2 : 0, 'day')
        .hour(h)
        .minute(m);
      title = match[6].trim();
      remind = !!match[3];
    }
  }
  if (!date && (view === 'today' || view === 'week')) date = now.hour(18).minute(0);
  return {
    id: uid(),
    title,
    note: '',
    list: ['all', 'inbox', 'today', 'week', 'done'].includes(view) ? '' : view,
    due: date?.format(stamp) ?? '',
    priority: 0,
    remind,
    done: false,
    repeat: '',
    steps: [],
    file: '',
  };
}
export function toggleTask(tasks: Todo[], task: Todo, now = dayjs()) {
  const updated = tasks.map((t) => (t.id === task.id ? { ...t, done: !t.done, repeat: '' as const } : t));
  if (!task.done && task.repeat && task.due) {
    // Skip missed occurrences without creating a backlog. Preserve month-end where possible.
    const start = dayjs(task.due);
    const n = Math.max(1, now.diff(start, task.repeat));
    let next = start.add(n, task.repeat);
    if (!next.isAfter(now)) next = start.add(n + 1, task.repeat);
    updated.unshift({
      ...task,
      id: uid(),
      due: next.format(stamp),
      file: '',
      steps: task.steps.map((s) => ({ ...s, id: uid(), done: false })),
    });
  }
  return updated;
}
export function inView(t: Todo, view: string, today: Dayjs) {
  const day = t.due.slice(0, 10);
  switch (view) {
    case 'done':
      return t.done;
    case 'all':
      return true;
    case 'inbox':
      return !t.list;
    case 'today':
      return !!day && (day === today.format('YYYY-MM-DD') || (!t.done && day < today.format('YYYY-MM-DD')));
    case 'week':
      return !!day && day >= today.format('YYYY-MM-DD') && day <= today.add(6, 'day').format('YYYY-MM-DD');
    default:
      return t.list === view;
  }
}
export function reorder(tasks: Todo[], from: string, to: string) {
  const a = tasks.findIndex((t) => t.id === from),
    b = tasks.findIndex((t) => t.id === to);
  if (a < 0 || b < 0 || a === b) return tasks;
  const next = [...tasks];
  next.splice(b, 0, next.splice(a, 1)[0]);
  return next;
}
