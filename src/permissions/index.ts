import type { PermissionsConfig } from '../core/config.ts'
import { NotImplementedError } from '../core/errors.ts'
import type { PermissionEngine } from '../core/types.ts'

export interface PermissionEngineOptions {
  config: PermissionsConfig
  /** Absolute project root. */
  projectRoot: string
  /** Harness state root (`~/.wanli`); always protected from writes. */
  home: string
  /** YAML file for `project`-scope remembered answers, outside the project tree. */
  rememberedRulesFile: string
}

/** Rule-based allow/ask/deny engine. See docs/architecture.md#permissions. */
export async function createPermissionEngine(
  _options: PermissionEngineOptions,
): Promise<PermissionEngine> {
  throw new NotImplementedError('createPermissionEngine')
}
