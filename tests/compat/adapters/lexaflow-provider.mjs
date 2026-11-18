import { appendFile, readFile } from 'node:fs/promises'

const input = JSON.parse(await readFile('input.json', 'utf8'))
export const controller = new AbortController()
let requests = 0
export const adapter = {
  name: 'compat-echo', capabilities: { usage: false },
  validateConfig() {}, async checkStatus() { return { available: true } },
  async translateBatch(request) {
    if (Date.now() >= input.limits.deadlineAt || requests >= input.limits.maxRequests) throw new Error('Synthetic cell exhausted')
    requests += 1
    await appendFile('requests.jsonl', `${JSON.stringify({ ids: request.texts.map(text => text.id), values: request.texts.map(text => text.value) })}\n`)
    if (input.scenario.fault === 'abort') { controller.abort(); throw controller.signal.reason }
    if (input.scenario.fault === 'refusal') throw new Error('Synthetic provider refusal')
    return { translations: request.texts.map(text => ({ id: text.id, translatedValue: input.scenario.fault === 'invalid-response' ? '' : text.value })) }
  },
}
export const config = {
  sourceLocale: input.fixture.sourceLocale, targetLocales: [input.fixture.targetLocale],
  sourceFiles: ['source.json'], outputDir: 'output', outputFormat: 'vue-i18n',
  interpolation: { prefix: '{', suffix: '}' }, adapter,
  translation: { retries: 0, batchSize: 100 },
}
