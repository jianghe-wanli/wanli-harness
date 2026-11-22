import { NotImplementedError } from '../core/errors.ts'

/**
 * CLI entry. Returns the process exit code. See docs/architecture.md#cli.
 *
 * @param _argv Arguments after the executable name.
 */
export async function main(_argv: string[]): Promise<number> {
  throw new NotImplementedError('cli main')
}
