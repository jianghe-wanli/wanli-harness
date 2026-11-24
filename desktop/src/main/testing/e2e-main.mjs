// Entry of the Electron process in the end-to-end check: the built main
// process, unchanged, except that the native folder picker (which cannot be
// driven reliably from a script) answers with the folder the runner names.
import { dialog } from 'electron'

dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [process.env.E2E_PICK_FOLDER] })
await import('../../../out/main/index.js')
