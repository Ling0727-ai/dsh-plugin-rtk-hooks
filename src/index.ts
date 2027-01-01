import { spawn } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

type CommandArgs = { command?: unknown }
type TextBlock = { type: 'text'; text: string }

export const name = 'rtk-hooks'
export const inject = ['tools']

/** Command prefixes that are worth a denial because their output is usually large. */
export const DEFAULT_DENY_ONLY = [
  'git log', 'git diff', 'git show',
  'cargo test', 'cargo build', 'cargo clippy', 'cargo check',
  'pytest', 'go test', 'go build', 'go vet',
  'tsc', 'vitest', 'jest',
  'grep', 'rg', 'find', 'fd',
  'cat', 'tail', 'head',
  'docker logs', 'kubectl logs',
  'gh pr list', 'gh issue list',
]

export interface Config {
  /** Ask the model to retry with RTK when RTK has a rewrite for the command. */
  denyOnMiss?: boolean
  /** Run `rtk pipe` on text output. Disabled by default because filter selection is heuristic. */
  filterOutput?: boolean
  /** RTK executable name or absolute path. */
  executable?: string
  /** Maximum denials for one exact command before allowing it, preventing retry loops. */
  maxDenialsPerCommand?: number
  /** Timeout for each RTK subprocess. */
  timeoutMs?: number
  /** Explicit RTK filter names keyed by executable command (for example `{ git: 'git' }`). */
  filters?: Record<string, string>
  /** Command prefixes eligible for denial. An empty list denies every command RTK can rewrite. */
  denyOnly?: string[]
  /** Do not filter a result that reports a failed command. Defaults to true. */
  skipFilterOnFailure?: boolean
  /** Re-attach DSH result markers (exit code, stderr, truncation notices) after filtering. */
  preserveMarkers?: boolean
  /** Replace the suggested `rtk` with the configured executable path so the retry can run. */
  rewriteSuggestion?: boolean
}

export const Config: z<Config> = z.object({
  denyOnMiss: z.boolean().default(true),
  filterOutput: z.boolean().default(false),
  executable: z.string().default('rtk'),
  maxDenialsPerCommand: z.number().default(3),
  timeoutMs: z.number().default(5000),
  filters: z.object({}).default({}) as unknown as z<NonNullable<Config['filters']>>,
  denyOnly: z.array(z.string()).default(DEFAULT_DENY_ONLY),
  skipFilterOnFailure: z.boolean().default(true),
  preserveMarkers: z.boolean().default(true),
  rewriteSuggestion: z.boolean().default(true),
})

interface ResolvedConfig extends Config {
  denyOnMiss: boolean
  filterOutput: boolean
  executable: string
  maxDenialsPerCommand: number
  timeoutMs: number
  filters: Record<string, string>
  denyOnly: string[]
  skipFilterOnFailure: boolean
  preserveMarkers: boolean
  rewriteSuggestion: boolean
}

export interface RtkResult {
  stdout: string
  code: number
}

export type RtkRunner = (args: readonly string[], config: ResolvedConfig, stdin?: string) => Promise<RtkResult>

export interface ApplyDeps {
  run?: RtkRunner
}

const COMMAND_TOOLS = new Set(['bash', 'pwsh'])

/** Result lines the bash/pwsh tools append; losing them hides failures and spill paths. */
const MARKER_RE = /^\[(?:exit code: -?\d+|timed out after \d+ms|stopped: .*|killed by signal: .*|sandbox: .*|still running after .*|output truncated; full output: .*|some output was dropped from memory; full output: .*|escalation .*)\]$/

function isFailureMarker(line: string): boolean {
  const exit = line.match(/^\[exit code: (-?\d+)\]$/)
  if (exit) return Number(exit[1]) !== 0
  return /^\[(?:timed out after|killed by signal:|stopped:|sandbox:)/.test(line)
}

function commandOf(exec: ToolExecution): string | undefined {
  if (!COMMAND_TOOLS.has(exec.name)) return undefined
  if (typeof exec.arguments !== 'object' || exec.arguments === null) return undefined
  const command = (exec.arguments as CommandArgs).command
  return typeof command === 'string' && command.trim() !== '' ? command.trim() : undefined
}

function runRtk(args: readonly string[], config: ResolvedConfig, stdin?: string): Promise<RtkResult> {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(config.executable, [...args], { windowsHide: true, shell: false })
    } catch {
      resolve({ stdout: '', code: 1 })
      return
    }
    let stdout = ''
    let settled = false
    const finish = (code: number) => {
      if (settled) return
      settled = true
      resolve({ stdout, code })
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.on('error', () => finish(1))
    child.on('close', (code) => finish(code ?? 1))
    const timer = setTimeout(() => { child.kill(); finish(1) }, config.timeoutMs)
    child.once('close', () => clearTimeout(timer))
    if (stdin !== undefined) {
      child.stdin.end(stdin)
    } else {
      child.stdin.end()
    }
  })
}

function suggestedCommand(output: string, original: string): string | undefined {
  const candidate = output.trim().split(/\r?\n/)[0]?.trim()
  if (!candidate || candidate === original || candidate.startsWith('No rewrite for:')) return undefined
  return candidate
}

function tokens(command: string): string[] {
  const source = command.trim().replace(/^&\s*/, '')
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source)) !== null) out.push(match[1] ?? match[2] ?? match[3] ?? '')
  return out
}

function basenameOf(token: string | undefined): string {
  if (!token) return ''
  return (token.split(/[\\/]/).pop() ?? token).replace(/\.exe$/i, '').toLowerCase()
}

function isRtkCommand(command: string, config: ResolvedConfig): boolean {
  const first = tokens(command)[0]
  if (!first) return false
  const base = basenameOf(first)
  return base === 'rtk' || base === basenameOf(config.executable)
}

function segments(command: string): string[] {
  return command
    .split(/;|&&|\|\|/)
    .map(part => part.trim())
    .filter(part => part !== '')
}

function matchesDenyOnly(command: string, denyOnly: readonly string[]): boolean {
  if (denyOnly.length === 0) return true
  return segments(command).some((segment) => {
    const normalized = segment.replace(/\s+/g, ' ').toLowerCase()
    return denyOnly.some((prefix) => {
      const wanted = prefix.trim().replace(/\s+/g, ' ').toLowerCase()
      if (wanted === '') return false
      return normalized === wanted || normalized.startsWith(`${wanted} `)
    })
  })
}

/** Strip the leading `rtk` from every command in an RTK rewrite, leaving the underlying command. */
function underlyingCommand(command: string, config: ResolvedConfig): string {
  const exe = basenameOf(config.executable)
  return segments(command)
    .map((segment) => {
      const words = tokens(segment)
      const base = basenameOf(words[0])
      if (base !== 'rtk' && base !== exe) return segment
      return words.slice(1).join(' ')
    })
    .filter(part => part !== '')
    .join('; ')
}

/** True when the command is a single pipeline-free invocation (safe to filter output of). */
function isSimpleCommand(command: string): boolean {
  const bare = command.replace(/"([^"]*)"|'([^']*)'/g, '""')
  return !/[;|&`]|\$\(/.test(bare)
}

function quoteIfNeeded(path: string): string {
  return /[\s"']/.test(path) ? `"${path.replace(/"/g, '\\"')}"` : path
}

/** `rtk hook check` always suggests a bare `rtk ...`; use the configured path when it is not bare. */
function applyExecutable(suggestion: string, config: ResolvedConfig): string {
  if (!/[\\/]/.test(config.executable)) return suggestion
  const quoted = quoteIfNeeded(config.executable)
  return suggestion.replace(/(^|[;&|])(\s*)rtk\b/g, (_match, sep: string, space: string) => {
    const gap = sep === '' ? '' : space || ' '
    return `${sep}${gap}${quoted}`
  })
}

function filterFor(command: string, config: ResolvedConfig): string | undefined {
  const words = tokens(command)
  const key = basenameOf(words[0])
  if (!key) return undefined
  const explicit = config.filters[key]
  if (explicit) return explicit
  const sub = words[1]?.toLowerCase() ?? ''
  switch (key) {
    case 'git':
      if (sub === 'diff') return 'git-diff'
      if (sub === 'status') return 'git-status'
      if (sub === 'log') return 'git-log'
      return undefined
    case 'cargo':
      return sub === 'test' ? 'cargo-test' : undefined
    case 'go':
      if (sub === 'test') return 'go-test'
      if (sub === 'build') return 'go-build'
      return undefined
    case 'ruff':
      if (sub === 'check') return 'ruff-check'
      if (sub === 'format') return 'ruff-format'
      return undefined
    case 'pytest':
      return 'pytest'
    case 'vitest':
      return 'vitest'
    case 'tsc':
      return 'tsc'
    case 'mypy':
      return 'mypy'
    case 'phpunit':
      return 'phpunit'
    case 'pest':
      return 'pest'
    case 'phpstan':
      return 'phpstan'
    case 'prettier':
      return 'prettier'
    case 'grep':
      return 'grep'
    case 'rg':
      return 'rg'
    case 'find':
      return 'find'
    case 'fd':
      return 'fd'
    default:
      return undefined
  }
}

function textBlocks(result: ToolExecutionResult): TextBlock[] | undefined {
  const blocks = result.content.filter((block): block is TextBlock => block.type === 'text')
  return blocks.length === result.content.length && blocks.length > 0 ? blocks : undefined
}

interface SplitResult {
  body: string
  stderr?: string
  markers: string[]
}

/** Separate the DSH-appended markers and `[stderr]` section from the command's own output. */
function splitResult(text: string): SplitResult {
  const lines = text.split('\n')
  const markers: string[] = []
  while (lines.length > 0 && MARKER_RE.test(lines[lines.length - 1] ?? '')) {
    markers.unshift(lines.pop() as string)
  }
  const stderrAt = lines.lastIndexOf('[stderr]')
  if (stderrAt >= 0) {
    return {
      body: lines.slice(0, stderrAt).join('\n'),
      stderr: lines.slice(stderrAt + 1).join('\n'),
      markers,
    }
  }
  return { body: lines.join('\n'), markers }
}

function assemble(body: string, stderr: string | undefined, markers: readonly string[], preserveMarkers: boolean): string {
  const parts = [body]
  if (stderr !== undefined && stderr !== '') parts.push('[stderr]', stderr)
  if (preserveMarkers && markers.length > 0) parts.push(...markers)
  return parts.join('\n')
}

export function apply(ctx: Context, input: Config, deps: ApplyDeps = {}): void {
  const provided = Object.fromEntries(
    Object.entries(input ?? {}).filter(([, value]) => value !== undefined),
  ) as Config
  const config: ResolvedConfig = {
    ...{
      denyOnMiss: true,
      filterOutput: false,
      executable: 'rtk',
      maxDenialsPerCommand: 3,
      timeoutMs: 5000,
      filters: {},
      denyOnly: DEFAULT_DENY_ONLY,
      skipFilterOnFailure: true,
      preserveMarkers: true,
      rewriteSuggestion: true,
    },
    ...provided,
    maxDenialsPerCommand: Math.max(1, Math.floor(provided.maxDenialsPerCommand ?? 3)),
    timeoutMs: Math.max(50, Math.floor(provided.timeoutMs ?? 5000)),
  }
  const run = deps.run ?? runRtk
  const denials = new Map<string, number>()
  let availability: Promise<boolean> | undefined
  let reportedUnavailable = false

  /** RTK must actually run before it may deny anything; otherwise every retry fails. */
  const ensureAvailable = (): Promise<boolean> => {
    availability ??= run(['--version'], config)
      .then((result) => result.code === 0)
      .catch(() => false)
      .then((available) => {
        if (!available && !reportedUnavailable) {
          reportedUnavailable = true
          ctx.logger?.warn(`${name}: RTK is unavailable at "${config.executable}"; passing commands through unchanged`)
        }
        return available
      })
    return availability
  }

  const suggestions = new Map<string, Promise<string | undefined>>()
  /** RTK's own rewrite logic decides which commands it can handle; cache one lookup per command. */
  const suggestionFor = (command: string): Promise<string | undefined> => {
    const cached = suggestions.get(command)
    if (cached) return cached
    const pending = run(['hook', 'check', command], config)
      .then(result => (result.code === 0 ? suggestedCommand(result.stdout, command) : undefined))
      .catch(() => undefined)
    suggestions.set(command, pending)
    return pending
  }

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const command = commandOf(exec)
    if (!config.denyOnMiss || command === undefined) return next()
    if (isRtkCommand(command, config)) return next()
    if (!(await ensureAvailable())) return next()
    const suggestion = await suggestionFor(command)
    if (!suggestion) return next()
    // Deny when either the typed command or the command RTK would actually run matches denyOnly.
    const target = underlyingCommand(suggestion, config)
    if (!matchesDenyOnly(command, config.denyOnly) && !matchesDenyOnly(target, config.denyOnly)) return next()
    const count = (denials.get(command) ?? 0) + 1
    denials.set(command, count)
    if (count > config.maxDenialsPerCommand) {
      ctx.logger?.warn(`${name}: allowing command after ${config.maxDenialsPerCommand} denials: ${command}`)
      return next()
    }
    const rewritten = config.rewriteSuggestion ? applyExecutable(suggestion, config) : suggestion
    return {
      kind: 'deny',
      reason: `RTK can reduce this command's output. Retry with: ${rewritten} (attempt ${count}/${config.maxDenialsPerCommand})`,
    }
  })

  /** Fall back to RTK's own rewrite to pick a filter when the static map has no entry. */
  const filterFromSuggestion = async (command: string): Promise<string | undefined> => {
    const suggestion = await suggestionFor(command)
    if (!suggestion || !isSimpleCommand(suggestion)) return undefined
    return filterFor(underlyingCommand(suggestion, config), config)
  }

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    if (!config.filterOutput || !COMMAND_TOOLS.has(exec.name) || result.isError) return next()
    const command = commandOf(exec)
    if (command === undefined || isRtkCommand(command, config)) return next()
    let filter = filterFor(command, config)
    if (!filter) {
      if (!(await ensureAvailable())) return next()
      filter = await filterFromSuggestion(command)
    }
    if (!filter) return next()
    const blocks = textBlocks(result)
    if (!blocks) return next()
    if (!(await ensureAvailable())) return next()
    const source = blocks.map(block => block.text).join('\n')
    const { body, stderr, markers } = splitResult(source)
    if (config.skipFilterOnFailure && markers.some(isFailureMarker)) return next()
    const filtered = await run(['pipe', '--filter', filter], config, body).catch(() => ({ stdout: '', code: 1 }))
    if (filtered.code !== 0 || filtered.stdout.trim() === '') return next()
    const text = assemble(filtered.stdout.replace(/\s+$/, ''), stderr, markers, config.preserveMarkers)
    if (text.length >= source.length) return next()
    return { kind: 'accept', content: [{ type: 'text', text }] }
  })
}
