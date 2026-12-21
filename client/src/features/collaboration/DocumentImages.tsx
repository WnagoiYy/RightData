import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { App, Image } from 'antd';
import { commands } from '@uiw/react-md-editor';
export { default as MDEditor } from '@uiw/react-md-editor';
import rehypeSanitize from 'rehype-sanitize';
import type { Api } from '../../lib/api';

const mime = ['image/png', 'image/jpeg', 'image/gif'];
type Source = { api: Api; documentId?: string; files: Map<string, File> };
const Images = createContext<Source | null>(null);

function DocumentImage({ src, alt }: ComponentProps<'img'>) {
  const source = useContext(Images)!;
  const id = typeof src === 'string' && /^rd-image\/([a-f0-9]{32})$/.exec(src)?.[1];
  const file = id ? source.files.get(id) : undefined;
  const [image, setImage] = useState<{ id: string; url: string }>();
  const [open, setOpen] = useState(false);
  const [attempt, retry] = useState(0);
  const { api, documentId } = source;
  useEffect(() => {
    if (!id) return;
    if (file) {
      const url = URL.createObjectURL(file);
      setImage({ id, url });
      return () => URL.revokeObjectURL(url);
    }
    if (!documentId) return;
    let current = true;
    api.request<{ mime: string; data: string }>('/api/v1/collaboration/file', {
      query: { kind: 'knowledge', id: documentId, stage: 'image:' + id },
    }).then(result => {
      if (!mime.includes(result.mime)) throw new Error('图片格式无效');
      if (current) setImage({ id, url: 'data:' + result.mime + ';base64,' + result.data });
    }).catch(() => { if (current) setImage({ id, url: '' }); });
    return () => { current = false; };
  }, [id, file, documentId, api, attempt]);
  if (!id) return <img src={src} alt={alt} />;
  if (image?.id !== id) return <span>{file || documentId ? '图片加载中…' : '图片缺失'}</span>;
  if (!image.url) return <button type="button" onClick={() => retry(n => n + 1)}>图片加载失败，重试</button>;
  return <Image.PreviewGroup items={[image.url]} preview={{ open, onOpenChange: setOpen }}>
    <img src={image.url} alt={alt || '文档图片'} role="button" tabIndex={0} style={{ cursor: 'zoom-in' }}
      onClick={() => setOpen(true)} onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(true); }
      }} />
  </Image.PreviewGroup>;
}

export const documentPreview = { rehypePlugins: [rehypeSanitize], components: { img: DocumentImage } };

export async function encodeDocumentImages(files: Map<string, File>, content: string) {
  const images: Record<string, string> = {};
  let size = 0;
  for (const [id, file] of files) {
    if (!content.includes('rd-image/' + id)) continue;
    size += file.size;
    if (size > 12 * 1024 ** 2) throw new Error('每篇文档的图片合计不能超过 12 MB');
    images[id] = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('无法读取图片，请重新插入'));
      reader.readAsDataURL(file);
    });
  }
  return images;
}

export function DocumentBody({ api, documentId, files, children, onChange }: Source & {
  children: (toolbar: ReturnType<typeof commands.getCommands>) => ReactNode;
  onChange?: (text: string) => void;
}) {
  const { notification } = App.useApp();
  const picker = useRef<HTMLInputElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const toolbar = useMemo(() => commands.getCommands().map(command => command.name === 'image' ? {
    ...command, buttonProps: { title: '插入图片', 'aria-label': '插入图片' },
    execute: () => picker.current?.click(),
  } : command), []);
  function insert(list: FileList) {
    const area = container.current?.querySelector('textarea');
    if (!area || !onChange || !list.length) return;
    const additions = Array.from(list);
    if (additions.some(f => !mime.includes(f.type) || !f.size || f.size > 5 * 1024 ** 2)) {
      notification.warning({ title: '请选择不超过 5 MB 的 PNG、JPEG 或 GIF 图片', placement: 'bottomRight' });
      return;
    }
    const markdown = additions.map(file => {
      const id = crypto.randomUUID().replace(/-/g, '');
      files.set(id, file);
      return '![图片](rd-image/' + id + ')';
    }).join('\n');
    const pos = area.selectionStart;
    onChange(area.value.slice(0, pos) + markdown + area.value.slice(area.selectionEnd));
    requestAnimationFrame(() => {
      area.focus();
      area.setSelectionRange(pos + markdown.length, pos + markdown.length);
    });
  }
  return <Images.Provider value={{ api, files, documentId }}>
    <div ref={container} data-color-mode="light"
      onPasteCapture={event => {
        const list = event.clipboardData.files;
        if (!onChange || !list.length || !(event.target instanceof HTMLTextAreaElement)) return;
        event.preventDefault();
        insert(list);
      }}
      onDragOver={event => { if (onChange && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => {
        if (!onChange || !event.dataTransfer.files.length) return;
        event.preventDefault();
        insert(event.dataTransfer.files);
      }}>
      {onChange && <input style={{ display: 'none' }} ref={picker} type="file" accept={mime.join(',')} multiple
        onChange={event => {
          if (event.target.files) insert(event.target.files);
          event.target.value = '';
        }} />}
      {children(toolbar)}
    </div>
  </Images.Provider>;
}
