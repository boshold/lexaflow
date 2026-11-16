import { Socket } from 'node:net'

if (process.argv.some(argument => argument === 'test:live' || /(?:^|[/\\=])vitest\.live\.config\.[cm]?[jt]s$/.test(argument) || /(?:^|[/\\])tests[/\\]live(?:[/\\].*)?$/.test(argument))) {
  throw new Error('OFFLINE_LIVE_TEST_DENIED: live tests require a separate authorized validation run')
}

const connect = Socket.prototype.connect
const allowedPorts = new Set((process.env.LEXAFLOW_TEST_LOOPBACK_PORTS ?? '').split(',').filter(Boolean))
const loopback = new Set(['localhost', '127.0.0.1', '::1'])

Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const options = typeof first === 'object' && first !== null ? first : undefined
  if (typeof options?.path === 'string' || (typeof first === 'string' && !/^\d+$/.test(first))) {
    return Reflect.apply(connect, this, args)
  }
  const port = options?.port ?? first
  const host = options?.host ?? (typeof args[1] === 'string' ? args[1] : 'localhost')
  if (loopback.has(host) && allowedPorts.has(String(port))) {
    return Reflect.apply(connect, this, args)
  }
  throw new Error('OFFLINE_NETWORK_DENIED: declare a loopback test port; hosted traffic is disabled')
}
