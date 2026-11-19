import { describe, expect, it } from 'vitest'
import { createFetchBatchClient } from '../../../../src/adapters/ai/batch-client.js'

function client() {
  const urls: string[] = []
  const instance = createFetchBatchClient({ apiKey: 'not-a-real-key', fetch: async (input, init) => {
    urls.push(String(input))
    if (init?.redirect !== 'error') throw new Error('redirects must fail')
    return new Response('{"custom_id":"lf-fr-1-a","result":{"type":"expired"}}\nnot json\n', { status: 200 })
  } })
  return { instance, urls }
}

describe('fetch batch client', () => {
  it('reads results from results_url on the API origin and skips broken lines', async () => {
    const { instance, urls } = client()
    const lines = await instance.results({ id: 'msgbatch_1', results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results?token=x' })
    expect(urls).toEqual(['https://api.anthropic.com/v1/messages/batches/msgbatch_1/results?token=x'])
    expect(lines).toEqual([{ custom_id: 'lf-fr-1-a', result: { type: 'expired' } }])
  })

  it('never sends the API key to another origin', async () => {
    const { instance, urls } = client()
    await instance.results({ id: 'msgbatch_1', results_url: 'https://elsewhere.example/results' })
    await instance.results({ id: 'msgbatch_1', results_url: null })
    expect(urls).toEqual(['https://api.anthropic.com/v1/messages/batches/msgbatch_1/results', 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results'])
  })
})
