import { useRef } from 'react'
import Editor, { type OnMount } from '@monaco-editor/react'
import { monaco } from '../../lib/monaco'

export default function SqlEditor({ value, onChange, onExecute, insertRef, selectionRef, wordWrap = 'on', language = 'sql', label = 'SQL 查询编辑器' }: {
  selectionRef?: { current: (() => string | undefined) | undefined }
  insertRef?: { current?: (text: string) => void }
  language?: 'sql' | 'javascript' | 'python'
  label?: string
  wordWrap?: 'on' | 'off'
  value: string
  onChange: (value: string) => void
  onExecute: () => void
}) {
  const executeRef = useRef(onExecute)
  executeRef.current = onExecute
  const mount: OnMount = editor => {
    if (selectionRef) {
      selectionRef.current = () => {
        const selection = editor.getSelection()
        if (!selection || selection.isEmpty()) return undefined
        return editor.getModel()?.getValueInRange(selection)
      }
      editor.onDidDispose(() => { selectionRef.current = undefined })
    }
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
    language={language}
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
      padding: selectionRef ? { top: 6, bottom: 6 } : { top: 12, bottom: 12 },
      tabSize: 2,
      wordWrap,
      renderLineHighlight: 'line',
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      scrollbar: { verticalScrollbarSize: 7, horizontalScrollbarSize: 7 },
    }}
  />
}
