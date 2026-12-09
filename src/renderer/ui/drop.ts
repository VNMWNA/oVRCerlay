function droppedFile(dt: DataTransfer | null): File | null {
  if (!dt) return null
  if (dt.files.length > 0) return dt.files[0] ?? null
  for (const item of dt.items) {
    if (item.kind === 'file') return item.getAsFile()
  }
  return null
}

/** ウィンドウ全体で .vrm ファイルのドラッグ&ドロップを受け付ける */
export function installVrmDrop(onFile: (file: File) => void) {
  addEventListener('dragenter', (e) => {
    e.preventDefault()
    document.body.classList.add('dropping')
  })
  addEventListener('dragover', (e) => {
    e.preventDefault()
    document.body.classList.add('dropping')
  })
  addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) document.body.classList.remove('dropping')
  })
  addEventListener('drop', (e) => {
    e.preventDefault()
    document.body.classList.remove('dropping')
    const file = droppedFile(e.dataTransfer)
    if (file) onFile(file)
  })
}
