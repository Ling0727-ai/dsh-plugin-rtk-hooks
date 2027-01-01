import test from 'node:test'
import assert from 'node:assert/strict'
import { name, apply, DEFAULT_DENY_ONLY } from '../lib/index.js'

function makeCtx() {
  const handlers = new Map()
  return {
    on(event, fn) { handlers.set(event, fn) },
    logger: { warn() {}, info() {} },
    handlers,
  }
}

const exec = (command, tool = 'bash') => ({ name: tool, arguments: { command } })
const allow = async () => ({ kind: 'allow' })
const ok = (text) => ({ isError: false, value: {}, content: [{ type: 'text', text }] })

function setup(config, responder) {
  const ctx = makeCtx()
  const calls = []
  const run = async (args, _config, stdin) => {
    calls.push({ args: [...args], stdin })
    return responder(args, stdin)
  }
  apply(ctx, config, { run })
  return {
    calls,
    pre: (command) => ctx.handlers.get('tools/pre-execute')(exec(command), allow),
    post: (command, text, extra = {}) => ctx.handlers.get('tools/post-execute')(exec(command), { ...ok(text), ...extra }, allow),
  }
}

const available = (args) => {
  if (args[0] === '--version') return { stdout: 'rtk 1.4.0\n', code: 0 }
  if (args[0] === 'hook') return { stdout: `rtk ${args[2]}\n`, code: 0 }
  return { stdout: '', code: 1 }
}

test('exports a DSH plugin', () => {
  assert.equal(name, 'rtk-hooks')
  assert.equal(typeof apply, 'function')
  assert.ok(DEFAULT_DENY_ONLY.includes('git diff'))
  assert.ok(!DEFAULT_DENY_ONLY.includes('git add'))
})

test('denies only commands in denyOnly', async () => {
  const { pre } = setup({ denyOnMiss: true, executable: 'rtk' }, available)
  assert.equal((await pre('git diff HEAD~1')).kind, 'deny')
  assert.equal((await pre('git add .')).kind, 'allow')
  assert.equal((await pre('git status')).kind, 'allow')
})

test('passes through when RTK is missing', async () => {
  const { pre, calls } = setup({ denyOnMiss: true }, () => ({ stdout: '', code: 1 }))
  assert.equal((await pre('git diff')).kind, 'allow')
  assert.deepEqual(calls.map(c => c.args[0]), ['--version'])
})

test('passes through when rtk hook check fails', async () => {
  const { pre } = setup({ denyOnMiss: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: '', code: 1 }
  })
  assert.equal((await pre('git diff')).kind, 'allow')
})

test('rewrites the suggestion to the configured executable path', async () => {
  const { pre } = setup({ denyOnMiss: true, executable: 'C:/tools/rtk.exe' }, available)
  const decision = await pre('git diff')
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /C:\/tools\/rtk\.exe git diff/)
})

test('rewrites every rtk in a compound suggestion', async () => {
  const { pre } = setup({ denyOnMiss: true, executable: 'C:/tools/rtk.exe' }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'rtk git status --short; rtk git log --oneline -5\n', code: 0 }
  })
  const decision = await pre('git status --short; git log --oneline -5')
  assert.equal(decision.kind, 'deny')
  assert.equal(
    decision.reason,
    "RTK can reduce this command's output. Retry with: C:/tools/rtk.exe git status --short; C:/tools/rtk.exe git log --oneline -5 (attempt 1/3)",
  )
})

test('keeps the bare suggestion when executable is a bare name', async () => {
  const { pre } = setup({ denyOnMiss: true, executable: 'rtk' }, available)
  const decision = await pre('git diff')
  assert.match(decision.reason, /Retry with: rtk git diff/)
})

test('allows a command after maxDenialsPerCommand', async () => {
  const { pre } = setup({ denyOnMiss: true, maxDenialsPerCommand: 2 }, available)
  assert.equal((await pre('git diff')).kind, 'deny')
  assert.equal((await pre('git diff')).kind, 'deny')
  assert.equal((await pre('git diff')).kind, 'allow')
})

test('does not deny an rtk command', async () => {
  const { pre } = setup({ denyOnMiss: true }, available)
  assert.equal((await pre('rtk git diff')).kind, 'allow')
  assert.equal((await pre('C:/tools/rtk.exe git diff')).kind, 'allow')
})

test('filters output and preserves DSH markers', async () => {
  const { post } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'compressed', code: 0 }
  })
  const decision = await post('git log -5', 'aaaa\nbbbb\ncccc\n[exit code: 0]')
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content[0].text, 'compressed\n[exit code: 0]')
})

test('does not filter a failed command', async () => {
  const { post, calls } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'compressed', code: 0 }
  })
  const decision = await post('cargo test', 'test result: FAILED\n[exit code: 101]')
  assert.equal(decision.kind, 'allow')
  assert.equal(calls.some(c => c.args[0] === 'pipe'), false)
})

test('does not filter timed out or sandbox-denied commands', async () => {
  const { post } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'compressed', code: 0 }
  })
  assert.equal((await post('git log', 'partial\n[timed out after 5000ms]')).kind, 'allow')
  assert.equal((await post('git log', 'x\n[sandbox: file access denied under read-only mode]')).kind, 'allow')
})

test('keeps the stderr section', async () => {
  const { post } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'O', code: 0 }
  })
  const decision = await post('git log -3', 'out line\nmore\n[stderr]\nwarning: x\n[exit code: 0]')
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content[0].text, 'O\n[stderr]\nwarning: x\n[exit code: 0]')
})

test('keeps the truncation notice', async () => {
  const { post } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'O', code: 0 }
  })
  const decision = await post('grep -r foo', 'x\ny\n[output truncated; full output: C:/tmp/spill.txt]')
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content[0].text, 'O\n[output truncated; full output: C:/tmp/spill.txt]')
})

test('does not accept a filter that is not shorter', async () => {
  const { post } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'a much longer filtered text than the original', code: 0 }
  })
  assert.equal((await post('git log', 'short')).kind, 'allow')
})

test('does not filter an rtk command twice', async () => {
  const { post, calls } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'compressed', code: 0 }
  })
  assert.equal((await post('rtk git log -5', 'aaaa\nbbbb\n[exit code: 0]')).kind, 'allow')
  assert.equal(calls.some(c => c.args[0] === 'pipe'), false)
})

test('denies a command RTK rewrites into a denyOnly command', async () => {
  const { pre } = setup({ denyOnMiss: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'rtk pytest -q\n', code: 0 }
  })
  const decision = await pre('python -m pytest -q')
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /Retry with: rtk pytest -q/)
})

test('denies when any segment of a compound rewrite is denyOnly', async () => {
  const { pre } = setup({ denyOnMiss: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'rtk git status --short; rtk git log --oneline -5\n', code: 0 }
  })
  assert.equal((await pre('git status --short; git log --oneline -5')).kind, 'deny')
})

test('picks a filter from RTK rewrite for a command the static map misses', async () => {
  const { post, calls } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    if (args[0] === 'hook') return { stdout: 'rtk pytest -q\n', code: 0 }
    return { stdout: 'compressed', code: 0 }
  })
  const decision = await post('python -m pytest -q', 'aaaa\nbbbb\ncccc\ndddd\n[exit code: 0]')
  assert.equal(decision.kind, 'accept')
  assert.deepEqual(calls.find(c => c.args[0] === 'pipe').args, ['pipe', '--filter', 'pytest'])
})

test('does not filter a compound command from a rewrite', async () => {
  const { post, calls } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    if (args[0] === 'hook') return { stdout: 'rtk git status; rtk git log -5\n', code: 0 }
    return { stdout: 'compressed', code: 0 }
  })
  assert.equal((await post('git status; git log -5', 'aaaa\nbbbb')).kind, 'allow')
  assert.equal(calls.some(c => c.args[0] === 'pipe'), false)
})

test('does not filter a command without a known filter', async () => {
  const { post, calls } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: 'compressed', code: 0 }
  })
  assert.equal((await post('git add .', 'aaaa\nbbbb')).kind, 'allow')
  assert.equal(calls.some(c => c.args[0] === 'pipe'), false)
})

test('does not filter an error result or a pipe failure', async () => {
  const { post } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    return { stdout: '', code: 1 }
  })
  assert.equal((await post('git log', 'aaaa\nbbbb', { isError: true })).kind, 'allow')
  assert.equal((await post('git log', 'aaaa\nbbbb')).kind, 'allow')
})

test('passes through when the filter process cannot start', async () => {
  const { post } = setup({ filterOutput: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    throw new Error('ENOENT')
  })
  assert.equal((await post('git log', 'aaaa\nbbbb')).kind, 'allow')
})

test('passes through when hook check throws', async () => {
  const { pre } = setup({ denyOnMiss: true }, (args) => {
    if (args[0] === '--version') return { stdout: 'rtk 1.4.0', code: 0 }
    throw new Error('EPIPE')
  })
  assert.equal((await pre('git diff')).kind, 'allow')
})

test('falls back when the executable cannot be spawned at all', async () => {
  const ctx = makeCtx()
  apply(ctx, { denyOnMiss: true, filterOutput: true, executable: 'definitely-not-rtk-9f3c' })
  const pre = await ctx.handlers.get('tools/pre-execute')(exec('git diff'), allow)
  assert.equal(pre.kind, 'allow')
  const post = await ctx.handlers.get('tools/post-execute')(
    exec('git log -5'),
    ok('aaaa\nbbbb\ncccc\n[exit code: 0]'),
    allow,
  )
  assert.equal(post.kind, 'allow')
})

test('works when RTK is missing during post-execute', async () => {
  const { post, calls } = setup({ filterOutput: true }, () => ({ stdout: '', code: 1 }))
  assert.equal((await post('git log', 'aaaa\nbbbb')).kind, 'allow')
  assert.equal(calls.length, 1)
})
