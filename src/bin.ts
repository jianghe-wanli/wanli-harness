#!/usr/bin/env node
import { main } from './cli/index.ts'
import { acp } from './server/acp/index.ts'
import { serve } from './server/index.ts'

const argv = process.argv.slice(2)
process.exitCode =
  argv[0] === 'serve'
    ? await serve(argv.slice(1))
    : argv[0] === 'acp'
      ? await acp(argv.slice(1))
      : await main(argv)
