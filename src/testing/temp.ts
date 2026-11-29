import { rmSync } from 'node:fs'

/**
 * Removes a test's temp directory. On Windows a directory cannot be removed while a
 * process sits in it, and the checkpointer's background `git gc` may outlive the test.
 */
export function removeTempDir(dir: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      return
    } catch (error) {
      if (process.platform !== 'win32' || attempt === 40) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
    }
  }
}
