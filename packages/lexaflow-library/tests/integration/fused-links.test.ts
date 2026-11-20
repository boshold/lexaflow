import { afterEach, describe, expect, it } from 'vitest'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { cleanupProjects, project } from './project-fixture.js'

afterEach(cleanupProjects)

describe('linked messages next to letters', () => {
  it('writes a link followed by letters in the brace form instead of refusing it (ja)', async () => {
    const f = await project({ legal: { terms: 'Terms', privacy: 'Privacy' }, agree: 'I agree to @:legal.terms and @:legal.privacy' }, { ja: {} })
    f.respond(request => ({
      translations: request.texts.map(text => {
        const tokens = text.value.match(/<x id="\d+">[^<]*<\/x>/g) ?? []
        return { id: text.id, translatedValue: tokens.length === 2 ? `${tokens[0]}と${tokens[1]}に同意します` : `JA ${text.value}` }
      }),
    }))
    const result = await runGroupedPipeline(f.context)
    expect(result.diagnostics.filter(diagnostic => diagnostic.severity === 'error')).toEqual([])
    expect(result).toMatchObject({ failed: 0, translated: 3 })
    expect((await f.read('ja')).agree).toBe("@:{'legal.terms'}と@:{'legal.privacy'}に同意します")
  })

  it('keeps a stored link with a fused trailing dot valid', async () => {
    const f = await project({ privacy: 'Privacy', see: 'See @:privacy.' }, { de: { privacy: 'Datenschutz', see: 'Siehe @:privacy.' } })
    const result = await runGroupedPipeline(f.context)
    expect(result).toMatchObject({ failed: 0 })
    expect((await f.read('de')).see).toBe('Siehe @:privacy.')
  })
})
