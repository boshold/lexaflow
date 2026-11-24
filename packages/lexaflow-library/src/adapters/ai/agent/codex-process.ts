import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { ExecutionCleanupError, executionShutdownDeadline, type ExecutionControl } from '../../../core/execution-control.js'
import { baseAgentEnv } from './shared.js'
import { AgentError } from './errors.js'
import { createOwnedProcesses } from './owned-process.js'

const Frame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), pid: z.number().int().positive(), args: z.array(z.string()) }),
  z.object({ type: z.literal('stdin'), data: z.string() }),
  z.object({ type: z.literal('end') }),
])

// This executable only transports bytes. Vendor code runs in a parent-owned process.
const BRIDGE = `
const net = require('node:net');
const socket = net.connect(process.env.LEXAFLOW_CODEX_SOCKET);
socket.setEncoding('utf8');
process.stdin.pause();
let pending = '';
let ended = false;
const send = value => socket.write(JSON.stringify(value)+'\\n');
socket.on('connect',()=>{send({type:'start',pid:process.pid,args:process.argv.slice(2)});process.stdin.resume();});
process.stdin.on('data',data=>send({type:'stdin',data:data.toString('base64')}));
process.stdin.on('end',()=>send({type:'end'}));
socket.on('data',chunk=>{
 pending += chunk.toString();
 let index;
 while((index=pending.indexOf('\\n'))>=0){
  const frame=JSON.parse(pending.slice(0,index)); pending=pending.slice(index+1);
  if(frame.type==='stdout')process.stdout.write(Buffer.from(frame.data,'base64'));
  else if(frame.type==='stderr')process.stderr.write(Buffer.from(frame.data,'base64'));
  else if(frame.type==='exit'){ended=true;process.exitCode=frame.code ?? 1;process.stdin.destroy();socket.end();}
 }
});
socket.on('error',()=>{process.exitCode=1;process.stdin.destroy();});
socket.on('close',()=>{process.stdin.destroy();if(!ended)process.exitCode=1;});
`

export interface CodexProcessOptions {
  executable: string
  nodeScript: boolean
  env: NodeJS.ProcessEnv
  onProcess?: (pid: number, kind: 'native' | 'bridge') => void
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

export async function createCodexEnvironment(cwd: string, source: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const home = join(cwd, 'home')
  const codexHome = join(home, '.codex')
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "file"\nforced_login_method = "chatgpt"\n', { mode: 0o600 })
  const authHome = source.CODEX_HOME ?? (source.HOME === undefined ? undefined : join(source.HOME, '.codex'))
  if (authHome !== undefined) await symlink(join(authHome, 'auth.json'), join(codexHome, 'auth.json'))
  return { ...baseAgentEnv(source, []), HOME: home, CODEX_HOME: codexHome }
}

export async function createCodexProcess(cwd: string, control: ExecutionControl, options: CodexProcessOptions) {
  control.throwIfStopped()
  if (process.platform === 'win32') throw new AgentError('unsupported', 'Subscription providers are not supported on Windows: process isolation requires POSIX process groups')
  const env = await createCodexEnvironment(cwd, options.env)
  const path = join(cwd, 'codex-bridge.cjs')
  await writeFile(path, `#!${process.execPath}\n${BRIDGE}`, { mode: 0o700 })
  await chmod(path, 0o700)
  const socketPath = join(cwd, 'codex.sock')
  const owner = createOwnedProcesses(control)
  const sockets = new Set<Socket>()
  const bridgePids = new Set<number>()
  let closed = false
  let startupError: AgentError | undefined
  let closePromise: Promise<void> | undefined
  const server = createServer(socket => {
    if (closed || sockets.size !== 0) { socket.destroy(); return }
    sockets.add(socket)
    socket.setEncoding('utf8')
    let pending = ''
    let child: ReturnType<typeof owner.spawn> | undefined
    const send = (value: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`) }
    socket.on('data', chunk => {
      pending += chunk.toString()
      try {
        let index: number
        while ((index = pending.indexOf('\n')) >= 0) {
          const frame = Frame.parse(JSON.parse(pending.slice(0, index)))
          pending = pending.slice(index + 1)
          if (closed) continue
          if (frame.type === 'start') {
            if (child !== undefined) throw new Error('Duplicate bridge startup')
            bridgePids.add(frame.pid)
            options.onProcess?.(frame.pid, 'bridge')
            child = options.nodeScript
              ? owner.spawn(process.execPath, [options.executable, ...frame.args], { cwd, env })
              : owner.spawn(options.executable, frame.args, { cwd, env })
            if (child.pid !== undefined) options.onProcess?.(child.pid, 'native')
            child.stdout.on('data', (data: Buffer) => send({ type: 'stdout', data: data.toString('base64') }))
            child.stderr.on('data', (data: Buffer) => send({ type: 'stderr', data: data.toString('base64') }))
            child.on('error', () => {
              startupError = new AgentError('cli-missing', 'AI_CLI_MISSING: Codex executable could not start')
              send({ type: 'exit', code: 1 }); socket.end()
            })
            child.once('close', code => send({ type: 'exit', code }))
            child.stdin.on('error', () => {})
          } else if (frame.type === 'stdin') child?.stdin.write(Buffer.from(frame.data, 'base64'))
          else child?.stdin.end()
        }
      } catch {
        socket.destroy()
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => { sockets.delete(socket); void owner.close().catch(() => {}) })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => { server.removeListener('error', reject); resolve() })
    })
    control.throwIfStopped()
  } catch (error) {
    server.close()
    await owner.close()
    throw error
  }
  return {
    path,
    env: { ...env, LEXAFLOW_CODEX_SOCKET: socketPath },
    error: () => startupError,
    close(): Promise<void> {
      closePromise ??= (async () => {
        closed = true
        const deadlineAt = executionShutdownDeadline(control)
        for (const socket of sockets) socket.destroy()
        const serverClosed = new Promise<void>(resolve => server.close(() => resolve()))
        // The SDK owns the bridge. Observe its exit alongside the native process under their shared deadline.
        const bridgesExited = [...bridgePids].map(pid => new Promise<void>((resolve, reject) => {
          const check = () => {
            if (!processExists(pid)) { resolve(); return }
            if (Date.now() >= deadlineAt) { reject(new ExecutionCleanupError()); return }
            setTimeout(check, 5)
          }
          check()
        }))
        const results = await Promise.allSettled([owner.close(), serverClosed, ...bridgesExited])
        for (const result of results) if (result.status === 'rejected') throw result.reason
      })()
      return closePromise
    },
  }
}
