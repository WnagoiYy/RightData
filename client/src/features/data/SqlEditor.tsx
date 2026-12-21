import { useRef } from 'react'
import Editor, { type OnMount } from '@monaco-editor/react'
import { monaco } from '../../lib/monaco'

export default function SqlEditor({ value, onChange, onExecute, insertRef, wordWrap = 'on', label = 'SQL 查询编辑器' }: {
  insertRef?: { current?: (text: string) => void }
  label?: string
  wordWrap?: 'on' | 'off'
  value: string
  onChange: (value: string) => void
  onExecute: () => void
}) {
  const executeRef = useRef(onExecute)
  executeRef.current = onExecute
  const mount: OnMount = editor => {
    if (insertRef) {
      insertRef.current = text => {
        const range = editor.getSelection()
        if (!range) return
        editor.pushUndoStop()
        editor.executeEdits('catalog', [{ range, text, forceMoveMarkers: true }])
        editor.pushUndoStop()
        editor.focus()
      }
      editor.onDidDispose(() => { insertRef.current = undefined })
    }
    editor.addAction({
      id: 'rightdata.execute-sql',
      label: '执行查询',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
      run: () => executeRef.current(),
    })
  }
  return <Editor
    height="100%"
    language="sql"
    theme="vs"
    value={value}
    onChange={next => onChange(next ?? '')}
    onMount={mount}
    loading={<div className="rd-sql-loading">正在加载编辑器…</div>}
    options={{
      ariaLabel: label,
      automaticLayout: true,
      fontFamily: '"Cascadia Code", "SFMono-Regular", Consolas, monospace',
      fontSize: 13,
      lineHeight: 21,
      minimap: { enabled: false },
      lineNumbersMinChars: 3,
      scrollBeyondLastLine: false,
      padding: { top: 12, bottom: 12 },
      tabSize: 2,
      wordWrap,
      renderLineHighlight: 'line',
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      scrollbar: { verticalScrollbarSize: 7, horizontalScrollbarSize: 7 },
    }}
  />
}
