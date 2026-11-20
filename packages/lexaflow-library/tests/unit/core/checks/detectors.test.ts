import { describe, expect, it } from 'vitest'
import { runChecks } from '../../../../src/core/checks/registry.js'

const run = (stage: 'admission' | 'qa', source: string, target: string) => runChecks(stage, {
  source: { raw: source, plain: source }, target: { raw: target, plain: target }, targetLocale: 'de', qa: {},
}).map(hit => `${hit.check}:${hit.certainty}`)

describe('new detectors on damaged answers', () => {
  it.each([
    ['uxxxx', 'Deputy', 'Zástupce \\u0161éfa', 'uxxxx:certain'],
    ['uxxxx', 'Deputy', 'Deu0161tník', 'uxxxx:likely'],
    ['control', 'Save', 'Speichern\u0007', 'control:certain'],
    ['control', 'Save changes', 'Änderungen\\nspeichern', 'control:certain'],
    ['control', 'Save your changes', 'Speichern  Sie Ihre Änderungen', 'control:likely'],
    ['entity', 'Terms & conditions', 'AGB &amp; Bedingungen', 'entity:certain'],
    ['entity', 'Terms &amp; conditions', 'AGB &amp;amp; Bedingungen', 'entity:certain'],
    ['entity', 'Save now', 'Jetzt&nbsp;speichern', 'entity:likely'],
    ['artefact', 'Save', '**Speichern**', 'artefact:likely'],
    ['artefact', 'Save', 'Übersetzung: Speichern', 'artefact:likely'],
    ['artefact', 'Save', '"Speichern"', 'artefact:likely'],
    ['artefact', 'Save', 'Speichern (formal)', 'artefact:likely'],
    ['duplicate', 'Save', 'Speichern Speichern', 'duplicate:likely'],
    ['duplicate', 'Save your changes', 'Speichern Sie Ihre. Speichern Sie Ihre', 'duplicate:likely'],
    ['truncation', 'Save your changes before you leave this page now.', 'Speichern Sie Ihre', 'truncation:likely'],
    ['truncation', 'Saved. Leave the page.', 'Gespeichert. Seite verlassen', 'truncation:likely'],
    ['control', 'Save changes', 'Änderungen\tspeichern', 'control:certain'],
    ['control', 'Save changes', 'Änderungen\rspeichern', 'control:certain'],
    ['entity', 'Terms and conditions', 'AGB &amp; Bedingungen', 'entity:likely'],
    ['truncation', `${'a'.repeat(39)}.`, `${'b'.repeat(19)}`, 'truncation:likely'],
  ])('%s: %s → %s', (_check, source, target, expected) => {
    expect(run('qa', source, target)).toContain(expected)
  })

  it.each([
    ['Save', 'Speichern'],
    ['Price: 5 €', 'Preis: 5 €'],
    ['"Quoted" text', '„Zitierter“ Text'],
    ['Children', 'anak-anak'],
    ['Save your changes.', 'Speichern Sie Ihre Änderungen.'],
    ['Click here (optional)', 'Hier klicken (optional)'],
    ['Use `npm`', 'Nutze `npm`'],
    ['Mail: \\u00e9', 'Mail: \\u00e9'],
    ['Please confirm the deletion of all selected files.', 'すべてのファイルの削除を確認してください'],
    ['Deputy', 'Deu0041tník'],
    ['Deputy', 'Deu00A0tník'],
    ['Deu0161tník', 'Deu0161tník'],
    ['Save\tchanges', 'Änderungen\tspeichern'],
    ['Less &lt; more', 'Weniger &lt; mehr'],
    ['Save', '""'],
    ['Save', 'Speichern"'],
    ['Save', '"Speichern'],
    ['Save', '"Speichern" und "mehr"'],
    ['Yes good', 'Ja gut Ja gut'],
    ['one two three one two three', 'eins zwei drei eins zwei drei'],
    ['Save your changes before you leave the page.', ''],
    ['Save your changes before you leave the page', 'Speichern Sie'],
    ['Save your changes before you leave the page.', 'Speichern Sie!'],
    ['Saved. Leave.', 'Gespeichert. Gut. Seite verlassen'],
    [`${'a'.repeat(38)}.`, `${'b'.repeat(10)}`],
    [`${'a'.repeat(39)}.`, `${'b'.repeat(20)}`],
  ])('no finding: %s → %s', (source, target) => {
    expect(run('qa', source, target).filter(hit => /^(uxxxx|control|entity|artefact|duplicate|truncation):/.test(hit))).toEqual([])
  })

  it('retries only certain hits at admission', () => {
    expect(run('admission', 'Deputy', 'Zástupce \\u0161éfa')).toEqual(['uxxxx:certain'])
    expect(run('admission', 'Save', '**Speichern**')).toEqual([])
  })
})
