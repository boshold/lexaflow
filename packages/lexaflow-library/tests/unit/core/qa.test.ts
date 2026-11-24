import { describe, expect, it } from 'vitest'
import { consistencyIndexForLocale, leftoverIndexForLocale, unchangedInOtherLocales, checkLocale, checkValue, flagTranslation, leftoverWordCounts } from '../../../src/core/qa.js'
import { qaFindingFingerprint } from '../../../src/core/qa-baseline.js'
import type { QaFinding } from '../../../src/types/qa.js'
import type { QaValueContext } from '../../../src/core/qa.js'
import { LeftoverIndex } from '../../../src/core/leftover.js'
import { ConsistencyIndex } from '../../../src/core/consistency.js'
import { VueI18nEmitter } from '../../../src/emitters/vue-i18n.js'
import { I18nextEmitter } from '../../../src/emitters/i18next.js'
import type { TranslationEntry } from '../../../src/types/entry.js'
import { PLURAL_FORMS_CASES } from './plural-forms-cases.js'
import { CLEAN_SENTENCES, ENCODING_CASES } from './encoding-cases.js'
import { SCRIPT_CASES } from './script-cases.js'
import { ALPHABET_CASES, MIXED_CORPUS } from './alphabet-cases.js'
import { misDecodedFinding } from '../../../src/core/encoding.js'
import { testEntry } from '../../support/entry.js'

const vue = new VueI18nEmitter().getInterpolationConfig()

function ctx(overrides: Partial<QaValueContext> = {}): QaValueContext {
  return {
    sourceLocale: 'en',
    targetLocale: 'de',
    sourceInterpolation: { prefix: '{', suffix: '}' },
    output: vue,
    pipePlurals: 'source',
    glossary: {},
    qa: {},
    ...overrides,
  }
}

function entry(value: string, overrides: Partial<TranslationEntry> = {}): TranslationEntry {
  return testEntry({ key: 'orders.title', namespace: 'admin', value, ...overrides })
}

function checks(source: string, target: string, context: QaValueContext = ctx(), overrides: Partial<TranslationEntry> = {}): string[] {
  return checkValue(entry(source, overrides), target, context).map(finding => `${finding.check}: ${finding.message}`)
}

describe('checkValue', () => {
  it('passes a clean translation', () => {
    expect(checks('Hello {name}, you have @:common.items.', 'Hallo {name}, du hast @:common.items.')).toEqual([])
  })

  it('placeholders: a bracketed link equals the bare one', () => {
    expect(checks('Accept the @:legal.terms now', "Akzeptiere jetzt die @:{'legal.terms'}")).toEqual([])
    expect(checks('See @.lower:legal.terms', "Siehe @:{'legal.terms'}")).toEqual([
      'placeholders: linked message @.lower:legal.terms missing; linked message @:legal.terms extra',
    ])
  })

  it('placeholders: missing, extra and renamed placeholders, linked messages and tags', () => {
    expect(checks('Hello {name}', 'Hallo')).toEqual(['placeholders: placeholder {name} missing'])
    expect(checks('Hello {name}', 'Hallo {name} {count}')).toEqual(['placeholders: placeholder {count} extra'])
    expect(checks('See @:common.date-format', 'Siehe @:common.date')).toEqual([
      'placeholders: linked message @:common.date-format missing; linked message @:common.date extra',
    ])
    expect(checks('<b>Total</b> {sum}', 'Summe {sum}')).toEqual(['placeholders: tag <b> missing; tag </b> missing'])
  })

  it('checks only i18next nesting keys and excludes them from translation evidence', () => {
    const context = ctx({ output: new I18nextEmitter().getInterpolationConfig() })
    expect(checks('$t(account.address)', '$t(account.address)', context)).toEqual([])
    expect(checks('$t(account.address)', '@:account.address', context))
      .toContain('placeholders: linked message $t(account.address) missing')
    expect(checks('Type @:alpha', 'Tippe @:beta', context)).toEqual([])
  })

  it('checks capitalization of cased letters outside the basic multilingual plane', () => {
    expect(checks('𐐀𐐨', 'lowercase', ctx()).filter(line => line.startsWith('capitalization')))
      .toEqual(['capitalization: starts with lower case, the source with upper case'])
  })

  it('placeholders: accepts reordered placeholders and source interpolation in another syntax', () => {
    expect(checks('{a} of {b} items', '{b} Elemente, davon {a}')).toEqual([])
    expect(checks('Hello {{ name }}', 'Hallo {name}', ctx({ sourceInterpolation: { prefix: '{{', suffix: '}}' } }))).toEqual([])
  })

  it('literal: flags invented vue-i18n literals but not brace and @ escapes written by the emitter', () => {
    expect(checks('Email: name@example.com', "E-Mail: name{'@'}example.com")).toEqual([])
    expect(checks('A or B', "A {'|'} B")).toEqual([
      "literal: literal {'|'} is not in the source",
    ])
    expect(checks("Price {'{'}net{'}'}", 'Preis netto')).toEqual([
      "literal: literal {'{'} missing; literal {'}'} missing",
    ])
    const braces = ctx({ sourceInterpolation: { prefix: '{{', suffix: '}}' } })
    expect(checks('Use {braces} here', "Verwende {'{'}braces{'}'} hier", braces)).toEqual([])
  })

  it('pipe-plurals: source mode keeps the source count', () => {
    expect(checks('one item | {count} items', 'ein Element | {count} Elemente')).toEqual([])
    expect(checks('one item | {count} items', '{count} Elemente', ctx())).toEqual(['pipe-plurals: expected 2 plural form(s), got 1'])
    expect(checks('one item | {count} items', 'jeden | {count} | {count}', ctx({ targetLocale: 'pl' }))).toEqual([
      'pipe-plurals: expected 2 plural form(s), got 3',
    ])
  })

  describe('plural-forms', () => {
    const cldr = (targetLocale: string, overrides: Partial<QaValueContext> = {}): QaValueContext => ctx({ targetLocale, pipePlurals: 'cldr', ...overrides })
    const forms = (source: string, target: string, context: QaValueContext): string[] => checks(source, target, context).filter(line => line.startsWith('plural-forms'))

    it('reports a form that lost the lead sentence', () => {
      expect(forms('Liste fertig. {count} Lied gewählt. | Liste fertig. {count} Lieder gewählt.', 'List done. {count} song chosen. | {count} songs chosen.', cldr('en'))).toEqual([
        'plural-forms: form 2 (other) has fewer sentences than form 1 (one)',
      ])
    })

    it('does not report a one form without the count in a locale where one is exactly 1', () => {
      expect(forms('{count} Datei | {count} Dateien', '1 song | {count} songs', cldr('en'))).toEqual([])
      expect(forms('{count} Datei | {count} Dateien', 'jedna píseň | {count} písně | {count} písní', cldr('cs'))).toEqual([])
      expect(forms('one song | {count} songs', '1 song | {count} songs', ctx())).toEqual([])
    })

    it('reports a one form without the count where one also covers 21 and 31', () => {
      expect(forms('{count} Datei | {count} Dateien', 'одна песня | {count} песни | {count} песен', cldr('ru'))).toEqual([
        'plural-forms: form 1 (one) lacks {count}',
      ])
    })

    it('does not report a legitimate short zero form', () => {
      expect(forms('{count} Datei ausgewählt | {count} Dateien ausgewählt', 'None | {count} file selected | {count} files selected', cldr('en'))).toEqual([])
    })

    it('reports a form much shorter than the longest and other placeholders', () => {
      expect(forms('{count} Lied im Album {album} | {count} Lieder im Album {album}', '{count} píseň v albu {album} | {count} písně v albu {album} | {count} x', cldr('cs'))).toEqual([
        'plural-forms: form 3 (other) is much shorter than form 1 (one); form 3 (other) lacks {album}',
      ])
      expect(forms('{count} Lied im Album {album} | {count} Lieder im Album {album}', '{count} píseň v albu {album} | {count} písně v albu {album} | {count} x', cldr('cs', { qa: { pluralForms: { minLengthRatio: 0.05 } } }))).toEqual([
        'plural-forms: form 3 (other) lacks {album}',
      ])
    })

    it('splits sentences at ., !, ? and 。 followed by a space or the end, not inside placeholders or literals', () => {
      expect(forms('{count} Datei | {count} Dateien', '{count} file. Saved! | {count} files.Saved', cldr('en'))).toEqual([
        'plural-forms: form 2 (other) has fewer sentences than form 1 (one)',
      ])
      expect(forms('{count} Datei | {count} Dateien', "{count} file {'.'} saved | {count} files saved", cldr('en'))).toEqual([])
      expect(forms('{count} Datei | {count} Dateien', '{count}件。保存しました | {count}件。保存しました', cldr('ja', { pluralForms: { ja: ['one', 'other'] } }))).toEqual([])
    })

    it('does not report what the forms of the source already show', () => {
      const de = (targetLocale: string): QaValueContext => cldr(targetLocale, { sourceLocale: 'de' })
      expect(forms('Erster Text | Zweiter Text {id}', 'First text | Second text {id}', de('en'))).toEqual([])
      expect(forms('Erster Text | Zweiter Text {id}', 'První text | Druhý text {id} | Druhý text {id}', de('cs'))).toEqual([])
      expect(forms('– | {count} Stunde | {count} Stunden (gesamt)', '– | {count} час | {count} часа | {count} часов (всего)', de('ru'))).toEqual([])
      expect(forms('– | {count} Stunde | {count} Stunden (gesamt)', '– | {count} hour | {count} hours (total)', de('en'))).toEqual([])
    })

    it('still reports a lost sentence when the forms of the source have it', () => {
      expect(forms('Fertig. {count} Datei. | Fertig. {count} Dateien.', 'Done. {count} file. | {count} files.', cldr('en', { sourceLocale: 'de' }))).toEqual([
        'plural-forms: form 2 (other) has fewer sentences than form 1 (one)',
      ])
      expect(forms('Erster Text | Zweiter Text {id}', '{id} první | {id} druhý | druhý', cldr('cs', { sourceLocale: 'de' }))).toEqual([
        'plural-forms: form 3 (other) lacks {id}',
      ])
    })

    it('decides a single integer over 1 to 200 when a zero form takes 0', () => {
      expect(forms('Kein Lied | Ein Lied | {n} Lieder', 'Aucune chanson | Une chanson | {n} chansons', cldr('fr', { sourceLocale: 'de' }))).toEqual([])
      expect(forms('{n} Lied | {n} Lieder', 'Une chanson | {n} chansons', cldr('fr', { sourceLocale: 'de' }))).toEqual([
        'plural-forms: form 1 (one) lacks {n}',
      ])
    })

    it('treats zero in an output.pluralForms override as one integer', () => {
      const defaultRule = cldr('cs', { sourceLocale: 'de', pluralForms: { cs: ['zero', 'one', 'other'] } })
      expect(forms('{count} Datei | {count} Dateien', 'Žádná píseň | Jedna píseň | {count} písní', defaultRule)).toEqual([])
    })

    it.each(PLURAL_FORMS_CASES)('$name: reported $report', ({ sourceLocale, source, targetLocale, target, pluralForms, report }) => {
      const found = forms(source, target, cldr(targetLocale, { sourceLocale, ...(pluralForms && { pluralForms }) }))
      expect(found.length > 0).toBe(report)
    })

    it('routes the French zero through an explicit override before checking the one form', () => {
      const context = cldr('fr', { pluralForms: { fr: ['zero', 'one', 'other'] } })
      expect(forms('{count} file | {count} files', 'Aucun | Un fichier | {count} fichiers', context)).toEqual([])
    })

    it('uses explicit labels in their recorded order, including localized count names', () => {
      const source = '{qty} unit | {qty} units'
      const context = cldr('en', {
        entryIdentity: item => item.key,
        countVariables: ['qty'],
        targetCategories: id => id === 'orders.title' ? ['other', 'one'] : undefined,
      })
      expect(forms(source, '{qty} items | One item', context)).toEqual([])
      expect(forms(source, 'Many files | {qty} entry', context)).toEqual(['plural-forms: form 1 (other) lacks {qty}'])
      expect(forms(source, 'Many files | {qty} entry', { ...context, targetCategories: () => ['other'] })).toEqual([])
    })

    it('uses the source labels when deciding whether an omitted placeholder was already absent', () => {
      const source = 'Entry | Entries {owner}'
      const target = 'Eintrag | Einträge {owner}'
      const context = cldr('de', { targetCategories: () => ['one', 'other'] })
      expect(forms(source, target, { ...context, sourceCategories: () => ['one', 'other'] })).toEqual([])
      expect(forms(source, target, { ...context, sourceCategories: () => ['other', 'one'] }))
        .toEqual(['plural-forms: form 1 (one) lacks {owner}'])
    })

    it('distinguishes a dedicated zero from a recurring zero and honors named targets', () => {
      const source = '{count} entry | {count} entries'
      const labels: NonNullable<QaValueContext['targetCategories']> = () => ['zero', 'one', 'other']
      const named = { targetCategories: labels, pipeExpectation: () => ({ forms: 3 }) }
      expect(forms(source, 'None | One | {count} others', cldr('fr', named))).toEqual([])
      expect(forms(source, 'None | {count} entry | {count} entries', cldr('lv', named)))
        .toEqual(['plural-forms: form 1 (zero) lacks {count}'])
      expect(forms(source, 'None | {count} entry | {count} entries', cldr('en', named))).toEqual([])
    })

    it('skips the length rule when the longest form is short', () => {
      const arabic = cldr('ar', { sourceLocale: 'de' })
      expect(forms('{count} Datei | {count} Dateien', 'لا ملفات | ملف واحد | ملفان | {count} ملفات | {count} ملفًا | {count} ملف', arabic)).toEqual([])
      expect(forms('{count} Datei | {count} Dateien', 'لا توجد ملفات محددة | ملف واحد | ملفان | {count} ملفات | {count} ملفًا | {count} ملف', arabic)).toEqual([
        'plural-forms: form 4 (few) is much shorter than form 1 (zero); form 5 (many) is much shorter than form 1 (zero); form 6 (other) is much shorter than form 1 (zero)',
      ])
    })

    it('leaves a wrong number of forms to pipe-plurals', () => {
      expect(checks('{count} Datei | {count} Dateien', 'x | {count} soubory', cldr('cs'))).toEqual(['pipe-plurals: expected 3 plural form(s) (one | few | other), got 2'])
    })
  })

  it('pipe-plurals: cldr mode expects the target locale categories', () => {
    const polish = ctx({ targetLocale: 'pl', pipePlurals: 'cldr' })
    expect(checks('one item | {count} items', 'jeden | {count} elementy | {count} elementów', polish)).toEqual([])
    expect(checks('one item | {count} items', 'jeden | {count} elementów', polish)).toEqual([
      'pipe-plurals: expected 3 plural form(s) (one | few | many), got 2',
    ])
    expect(checks('no items | one item | {count} items', 'brak | jeden | {count} elementy | {count} elementów', polish)).toEqual([])
    expect(checks('one item | {count} items', 'un article | {count} articles', ctx({ targetLocale: 'fr', pipePlurals: 'cldr', pluralForms: { fr: ['one', 'many', 'other'] } })))
      .toEqual(['pipe-plurals: expected 3 plural form(s) (one | many | other), got 2'])
  })

  it('pipe-plurals: a one-form count message accepts the full target set or one form', () => {
    const counted = (targetLocale: string): QaValueContext => ctx({ targetLocale, pipePlurals: 'cldr', countMessages: new Set(['admin::orders.title::::']) })
    expect(checks('{count} Dateien ausgewählt', '{count} file selected | {count} files selected', counted('en'))).toEqual([])
    expect(checks('{count} Dateien ausgewählt', '{count} vybraných souborů', counted('cs'))).toEqual([])
    expect(checks('{count} Dateien ausgewählt', '{count} soubor | {count} souborů', counted('cs'))).toEqual([
      'pipe-plurals: expected 1 or 3 plural form(s) (one | few | other), got 2',
    ])
    expect(checks('{count} Dateien ausgewählt', '{count} files | {count} files', ctx({ targetLocale: 'en', pipePlurals: 'cldr' }))).toEqual([
      'pipe-plurals: expected 1 plural form(s), got 2',
    ])
  })

  it('pipe-plurals: takes the expected forms and count flag from the runtime group', () => {
    const fromGroup = (countMessage: boolean): QaValueContext => ctx({ targetLocale: 'cs', pipePlurals: 'cldr',
      ...(countMessage ? { countMessages: new Set(['admin::orders.title::::']) } : {}),
      pipeExpectation: () => ({ forms: 3, categories: ['one', 'few', 'other'] }) })
    expect(checks('Datei | Dateien', 'Soubory', fromGroup(true))).toEqual([])
    expect(checks('Datei | Dateien', 'Soubor | Soubory | Souborů', fromGroup(true))).toEqual([])
    expect(checks('Datei | Dateien', 'Soubor | Soubory', fromGroup(true))).toEqual(['pipe-plurals: expected 1 or 3 plural form(s) (one | few | other), got 2'])
    expect(checks('Datei | Dateien', 'Soubory', fromGroup(false))).toEqual(['pipe-plurals: expected 3 plural form(s) (one | few | other), got 1'])
    expect(checks('Anhänge', 'Attachments', ctx({ targetLocale: 'en', pipeExpectation: () => ({ forms: 1, categories: [] }) }))).toEqual([])
  })

  it('pipe-plurals: cldr decimals expect a form for the decimal-only category', () => {
    const polish = ctx({ targetLocale: 'pl', pipePlurals: 'cldr', pluralDecimals: 'cldr' })
    expect(checks('one item | {count} items', 'jeden | {count} elementy | {count} elementów | {count} elementu', polish)).toEqual([])
    expect(checks('one item | {count} items', 'jeden | {count} elementy | {count} elementów', polish)).toEqual([
      'pipe-plurals: expected 4 plural form(s) (one | few | many | other), got 3',
    ])
  })

  it('pipe-plurals: a pipe inside a literal is not a form separator, and i18next has no pipe check', () => {
    expect(checks("A {'|'} B", "A {'|'} B ok")).toEqual([])
    const i18next = ctx({ output: new I18nextEmitter().getInterpolationConfig(), sourceInterpolation: { prefix: '{{', suffix: '}}' } })
    expect(checks('a | b', 'a', i18next)).toEqual([])
  })

  it('max-length and empty', () => {
    expect(checks('Save', 'Speichern', ctx(), { maxLength: 6 })).toEqual(['max-length: 9 characters, limit is 6'])
    expect(checks('Save', 'Speichern', ctx(), { maxLength: 9 })).toEqual([])
    expect(checks('Save', '  ')).toEqual(['empty: value is empty'])
  })

  it('glossary: a source term whose translation is missing in the target', () => {
    const glossary = { de: { invoice: 'Rechnung', 'delivery note': 'Lieferschein' } }
    expect(checks('Print the invoice', 'Rechnung drucken', ctx({ glossary }))).toEqual([])
    expect(checks('Print the invoice', 'Faktura drucken', ctx({ glossary }))).toEqual(['glossary: "invoice" should be "Rechnung"'])
    expect(checks('Invoices', 'Rechnungen', ctx({ glossary }))).toEqual([])
  })

  it('glossary: a key inside a longer key does not apply there', () => {
    const glossary = { es: { key: 'clave', 'car key': 'llave del coche' } }
    const spanish = ctx({ targetLocale: 'es', glossary })
    expect(checks('Lost car key', 'Llave del coche perdida', spanish)).toEqual([])
    expect(checks('Lost car key', 'Llave perdida', spanish)).toEqual(['glossary: "car key" should be "llave del coche"'])
    expect(checks('Enter the key', 'Introduce el código', spanish)).toEqual(['glossary: "key" should be "clave"'])
    expect(checks('Car key and key', 'Llave del coche y código', spanish)).toEqual(['glossary: "key" should be "clave"'])
  })

  it('glossary: plural and other suffix inflections of the expected translation count as present', () => {
    const glossary = { es: { tire: 'neumático', 'pallet truck': 'transpaleta manual', invoice: 'factura' } }
    const spanish = ctx({ targetLocale: 'es', glossary })
    expect(checks('Tire pressure', 'Presión de los neumáticos', spanish)).toEqual([])
    expect(checks('Tire', 'Neumáticos', spanish)).toEqual([])
    expect(checks('Rent a pallet truck', 'Alquilar transpaletas manuales', spanish)).toEqual([])
    expect(checks('Rent a pallet truck', 'Alquilar  Transpaleta   manual', spanish)).toEqual(['control: doubled spaces'])
    // true negatives: other word, more than three extra letters, words in another order, word fragment
    expect(checks('Rent a pallet truck', 'Alquilar una apiladora', spanish)).toEqual(['glossary: "pallet truck" should be "transpaleta manual"'])
    expect(checks('Rent a pallet truck', 'Alquilar manual transpaleta', spanish)).toEqual(['glossary: "pallet truck" should be "transpaleta manual"'])
    expect(checks('Open invoice', 'Abrir facturación', spanish)).toEqual(['glossary: "invoice" should be "factura"'])
    expect(checks('Open invoice', 'Abrir prefactura', spanish)).toEqual(['glossary: "invoice" should be "factura"'])
  })

  it('glossary: inflected forms per language group', () => {
    const glossary = {
      cs: { lock: 'zámek', 'pallet truck': 'nákladní vozík', father: 'otec', cart: 'vozík' },
      tr: { 'order number': 'sipariş numarası' },
      pl: { house: 'domek', building: 'budynek', invoice: 'faktura', 'delivery note': 'dokument dostawy' },
      ru: { call: 'звонок', father: 'отец' },
      fi: { invoice: 'lasku' },
    }
    const at = (targetLocale: string) => ctx({ targetLocale, glossary })
    expect(checks('Open lock', 'Otevřít zámku', at('cs'))).toEqual([])
    expect(checks('Load pallet truck', 'Náklad nákladního vozíku', at('cs'))).toEqual([])
    expect(checks('From father', 'Od otce', at('cs'))).toEqual([])
    expect(checks('From the order number', 'Sipariş numarasından', at('tr'))).toEqual([])
    expect(checks('No house', 'Brak domku', at('pl'))).toEqual([])
    expect(checks('In the building', 'W budynku', at('pl'))).toEqual([])
    expect(checks('On the invoice', 'Na fakturze', at('pl'))).toEqual([])
    expect(checks('Number of the delivery note', 'Numer dokumentu dostawy', at('pl'))).toEqual([])
    expect(checks('No call', 'Нет звонка', at('ru'))).toEqual([])
    expect(checks('From father', 'От отца', at('ru'))).toEqual([])
    expect(checks('Invoices', 'Laskuistamme', at('fi'))).toEqual([])

    // true negatives
    expect(checks('Load pallet truck', 'Náklad nákupního vozíku', at('cs'))).toEqual(['glossary: "pallet truck" should be "nákladní vozík"'])
    expect(checks('Load pallet truck', 'Nákladní auto', at('cs'))).toEqual(['glossary: "pallet truck" should be "nákladní vozík"'])
    expect(checks('Load pallet truck', 'Naložit nákladní vozidlo', at('cs'))).toEqual(['glossary: "pallet truck" should be "nákladní vozík"'])
    expect(checks('Cart', 'Vozidlo', at('cs'))).toEqual(['glossary: "cart" should be "vozík"'])
    expect(checks('Father', 'Otevřít', at('cs'))).toEqual(['glossary: "father" should be "otec"'])
    expect(checks('In the building', 'W budowie', at('pl'))).toEqual(['glossary: "building" should be "budynek"'])
    expect(checks('From the order number', 'Sipariş tarihinden', at('tr'))).toEqual(['glossary: "order number" should be "sipariş numarası"'])
  })

  it('glossary: a term of three letters or fewer keeps its letters in every language group', () => {
    const glossary = { cs: { house: 'dům' }, tr: { sea: 'deniz', ice: 'buz' } }
    expect(checks('A house', 'Jeden dům', ctx({ targetLocale: 'cs', glossary }))).toEqual([])
    expect(checks('From the house', 'Z domu', ctx({ targetLocale: 'cs', glossary }))).toEqual(['glossary: "house" should be "dům"'])
    expect(checks('On ice', 'Bez üstünde', ctx({ targetLocale: 'tr', glossary }))).toEqual(['glossary: "ice" should be "buz"'])
  })

  it('glossary: ending replacements of Slavic and Romance inflection count as present', () => {
    const glossary = {
      pl: { invoice: 'faktura', 'delivery note': 'dokument dostawy' },
      ru: { order: 'заказ' },
      cs: { cart: 'vozík' },
      es: { invoicing: 'facturación' },
    }
    const at = (targetLocale: string) => ctx({ targetLocale, glossary })
    expect(checks('Open invoice', 'Otwórz fakturę', at('pl'))).toEqual([])
    expect(checks('No invoice', 'Brak faktury', at('pl'))).toEqual([])
    expect(checks('In the invoice', 'W fakturze', at('pl'))).toEqual([])
    expect(checks('Print delivery note', 'Drukuj dokumentu dostawy', at('pl'))).toEqual([])
    expect(checks('Order list', 'Список заказов', at('ru'))).toEqual([])
    expect(checks('Order', 'Заказы', at('ru'))).toEqual([])
    expect(checks('Move to cart', 'Přesunout do vozíku', at('cs'))).toEqual([])
    expect(checks('Invoicing runs', 'Ejecuciones de facturaciones', at('es'))).toEqual([])

    // true negatives
    expect(checks('Open invoice', 'Otwórz rachunek', at('pl'))).toEqual(['glossary: "invoice" should be "faktura"'])
    expect(checks('Open invoice', 'Otwórz prefakturę', at('pl'))).toEqual(['glossary: "invoice" should be "faktura"'])
    expect(checks('Open invoice', 'Otwórz fakturowanie', at('pl'))).toEqual(['glossary: "invoice" should be "faktura"'])
    expect(checks('Print delivery note', 'Drukuj dostawy dokument', at('pl'))).toEqual(['glossary: "delivery note" should be "dokument dostawy"'])
    expect(checks('Order list', 'Список покупок', at('ru'))).toEqual(['glossary: "order" should be "заказ"'])
    expect(checks('Move to cart', 'Přesunout do košíku', at('cs'))).toEqual(['glossary: "cart" should be "vozík"'])
  })

  it('unchanged: non-trivial values equal to the source, with an allowlist', () => {
    expect(checks('Customer account', 'Customer account')).toEqual(['unchanged: same as the source'])
    expect(checks('Customer account', 'customer  account')).toContain('unchanged: same as the source')
    expect(checks('OK', 'OK')).toEqual([])
    expect(checks('{count} ×', '{count} ×')).toEqual([])
    expect(checks('Lexaflow Cloud', 'Lexaflow Cloud', ctx({ qa: { unchangedAllowlist: ['Lexaflow Cloud'] } }))).toEqual([])
  })

  it('unchanged: an allowlist map applies "*" and the target locale\'s own entries', () => {
    const qa = { unchangedAllowlist: { '*': ['IBAN Konto'], pl: ['Kran Station'], xx: ['Kran Station'] } }
    expect(checks('Kran Station', 'Kran Station', ctx({ targetLocale: 'pl', qa }))).toEqual([])
    expect(checks('Kran Station', 'Kran Station', ctx({ targetLocale: 'es', qa }))).toEqual(['unchanged: same as the source'])
    expect(checks('IBAN Konto', 'IBAN Konto', ctx({ targetLocale: 'es', qa }))).toEqual([])
  })

  it('length: ratio outside the configured range, only for longer sources', () => {
    expect(checks('Open the settings page', 'Öffnen')).toEqual(['length: length ratio 0.27 outside 0.3 to 3'])
    expect(checks('Open the settings page', 'Öffnen', ctx({ qa: { lengthRatio: { min: 0.2, max: 3 } } }))).toEqual([])
    expect(checks('Yes', 'Selbstverständlich ja')).toEqual([])
  })

  it('capitalization: first letter case differs, ignoring placeholders and caseless scripts', () => {
    expect(checks('Packing slip', 'albarán')).toEqual(['capitalization: starts with lower case, the source with upper case'])
    expect(checks('{count} items selected', '{count} Elemente ausgewählt')).toEqual([])
    expect(checks('<b>Packing</b> slip', '<b>albarán</b>')).toEqual(['capitalization: starts with lower case, the source with upper case'])
    expect(checks('Packing slip', '納品書', ctx({ targetLocale: 'ja', qa: { lengthRatio: { min: 0.1, max: 3 } } }))).toEqual([])
  })

  it('capitalization: skips abbreviations, model codes and values that start with a placeholder', () => {
    expect(checks('ABC analysis', 'análisis ABC')).toEqual([])
    expect(checks('Order crane', 'XL-Kran bestellen')).toEqual([])
    expect(checks('X200 crane', 'grúa X200')).toEqual([])
    expect(checks('Kran 3 ordered', '3 grúas pedidas')).toEqual([])
    expect(checks('{count} cranes', 'grúas: {count}')).toEqual([])
    expect(checks('Crane', 'grúa')).toEqual(['capitalization: starts with lower case, the source with upper case'])
    expect(checks('A crane', 'una grúa')).toEqual(['capitalization: starts with lower case, the source with upper case'])
  })

  const relaxed = (targetLocale: string, qa: QaValueContext['qa'] = {}): QaValueContext => ctx({ targetLocale, qa: { lengthRatio: { min: 0.01, max: 100 }, ...qa } })
  const only = (check: string, found: string[]): string[] => found.filter(finding => finding.startsWith(`${check}:`))

  it('reports a stray double quote the source does not have, and accepts localised quotes', () => {
    expect(checks('Borrowed books', 'Ouvrages empruntés"', ctx({ targetLocale: 'fr' }))).toContain('quotes: ends with ", which the source does not; the quotes are unpaired')
    expect(checks('Borrowed "books"', 'Ouvrages « empruntés »', ctx({ targetLocale: 'fr' })).filter(line => line.startsWith('quotes'))).toEqual([])
  })

  it('reports zero-width characters the source does not have', () => {
    expect(checks('Borrowed books', 'Ouvrages\u200B empruntés', ctx({ targetLocale: 'fr' }))).toContain('invisible: invisible characters U+200B the source does not have')
    expect(checks('Borrowed books', 'Ouvrages empruntés', ctx({ targetLocale: 'fr' })).filter(line => line.startsWith('invisible'))).toEqual([])
  })

  it.each(ENCODING_CASES)('encoding: $name ($locale)', ({ locale, source, target, reported, qaOnly }) => {
    expect(only('encoding', checks(source ?? 'Some text here', target, relaxed(locale))))
      .toEqual(reported === null ? [] : [`encoding: mis-decoded characters "${reported}"`])
    if (reported !== null) expect(misDecodedFinding(target, locale)?.certain).toBe(qaOnly !== true)
  })

  it.each(Object.entries(CLEAN_SENTENCES))('encoding: ten real %s sentences stay clean', (targetLocale, texts) => {
    for (const text of texts) expect(only('encoding', checks('Some text here', text, relaxed(targetLocale)))).toEqual([])
  })

  it.each(SCRIPT_CASES)('script: $name ($locale)', ({ locale, source, target, allow, reported }) => {
    expect(only('script', checks(source, target, relaxed(locale, allow ? { script: { allow } } : {}))))
      .toEqual(reported === null ? [] : [`script: ${reported}`])
  })

  it.each(ALPHABET_CASES)('alphabet: $name ($locale)', ({ locale, source, target, allow, reported }) => {
    expect(only('alphabet', checks(source ?? 'Some text here', target, relaxed(locale, allow ? { alphabet: { allow } } : {}))))
      .toEqual(reported === null ? [] : [`alphabet: ${reported}`])
  })

  it('alphabet: real sentences stay clean', () => {
    for (const [targetLocale, texts] of Object.entries(CLEAN_SENTENCES)) {
      for (const text of texts) expect(only('alphabet', checks('Some text here', text, relaxed(targetLocale)))).toEqual([])
    }
  })

  it.each(Object.entries(MIXED_CORPUS))('alphabet and encoding: names and loanwords stay clean (%s)', (targetLocale, values) => {
    for (const { source, target } of values) {
      expect(checks(source, target, relaxed(targetLocale)).filter(finding => /^(alphabet|encoding|script):/.test(finding))).toEqual([])
    }
  })

  it('alphabet: a mis-decoded value gets the encoding finding only, unless encoding is off', () => {
    expect(only('alphabet', checks('Some text', 'Zralá hruĹˇka', relaxed('cs')))).toEqual([])
    expect(only('alphabet', checks('Some text', 'Zralá hruĹˇka', relaxed('cs', { severity: { encoding: 'off' } }))))
      .toEqual(['alphabet: letters outside the cs alphabet: "hruĹˇka" (Ĺ)'])
  })

  it('script: real sentences stay clean', () => {
    for (const [targetLocale, texts] of Object.entries(CLEAN_SENTENCES)) {
      for (const text of texts) expect(only('script', checks('Some text here', text, relaxed(targetLocale)))).toEqual([])
    }
  })
})

describe('checkLocale leftover', () => {
  const de = ctx({ sourceLocale: 'de', targetLocale: 'fr' })

  it('reports source-language words left in the output, but not values equal to the source', () => {
    const entries = [entry('Lieferung bearbeiten', { key: 'edit' }), entry('Lieferschein ablegen', { key: 'print' })]
    const outputs = new Map([['admin::edit::::', 'Modifier la Lieferung'], ['admin::print::::', 'Lieferschein ablegen']])
    expect(checkLocale(entries, outputs, de).findings.map(finding => `${finding.key} ${finding.check} ${finding.severity}: ${finding.message}`)).toEqual([
      'edit leftover info: source-language words: Lieferung',
      'print unchanged warning: same as the source',
    ])
  })

  it('reads a severity per target locale, with * for the others', () => {
    const entries = [entry('Print the invoice', { key: 'print' })]
    const outputs = new Map([['admin::print::::', 'Faktura']])
    const qa = { severity: { glossary: { '*': 'error', fr: 'info', pl: 'off' }, length: { fr: 'warning' } } } as const
    const found = (targetLocale: string) => checkLocale(entries, outputs, ctx({ targetLocale, glossary: { [targetLocale]: { invoice: 'Rechnung' } }, qa }))
      .findings.map(finding => `${finding.check} ${finding.severity}`)
    expect(found('de')).toEqual(['glossary error'])
    expect(found('fr')).toEqual(['glossary info'])
    expect(found('pl')).toEqual([])
    expect(flagTranslation('Print the invoice', 'Faktura', ctx({ targetLocale: 'fr', glossary: { fr: { invoice: 'Rechnung' } }, qa }))).toEqual([])
    expect(flagTranslation('Print the invoice', 'Faktura', ctx({ targetLocale: 'de', glossary: { de: { invoice: 'Rechnung' } }, qa })).map(finding => finding.check)).toEqual(['glossary'])
  })

  it('reads qa.leftover options and can be turned off', () => {
    const entries = [entry('Lieferung bearbeiten', { key: 'edit' })]
    const outputs = new Map([['admin::edit::::', 'Modifier la Lieferung']])
    expect(checkLocale(entries, outputs, ctx({ ...de, qa: { leftover: { ignore: ['Lieferung'] } } })).findings).toEqual([])
    expect(checkLocale(entries, outputs, ctx({ ...de, qa: { leftover: { minLength: 10 } } })).findings).toEqual([])
    expect(checkLocale(entries, outputs, ctx({ ...de, qa: { severity: { leftover: 'off' } } })).findings).toEqual([])
  })

  it('reads qa.leftover.ignore and the allowlist per locale', () => {
    const entries = [entry('Lieferung bearbeiten', { key: 'edit' })]
    const outputs = new Map([['admin::edit::::', 'Modifier la Lieferung']])
    const ignore = { '*': ['Gabel'], fr: ['Lieferung'] }
    expect(checkLocale(entries, outputs, ctx({ ...de, qa: { leftover: { ignore } } })).findings).toEqual([])
    expect(checkLocale(entries, outputs, ctx({ ...de, targetLocale: 'es', qa: { leftover: { ignore } } })).findings).toHaveLength(1)
    expect(checkLocale(entries, outputs, ctx({ ...de, qa: { unchangedAllowlist: { fr: ['Lieferung'] } } })).findings).toEqual([])
  })

  it('ignores map keys that are not the target locale', () => {
    const entries = [entry('Lieferung bearbeiten', { key: 'edit' }), entry('Kran Station', { key: 'crane' })]
    const outputs = new Map([['admin::edit::::', 'Modifier la Lieferung'], ['admin::crane::::', 'Kran Station']])
    const plain = checkLocale(entries, outputs, de).findings
    const withOtherKey = checkLocale(entries, outputs, ctx({
      ...de,
      qa: { unchangedAllowlist: { xx: ['Kran Station', 'Lieferung'] }, leftover: { ignore: { xx: ['Lieferung'] } } },
    })).findings
    expect(plain.map(finding => finding.check)).toEqual(['leftover', 'unchanged'])
    expect(withOtherKey).toEqual(plain)
  })
})

describe('flagTranslation: longest glossary key', () => {
  it('flags a missing longer key, not the shorter key inside it', () => {
    const context = { targetLocale: 'fr', glossary: { fr: { light: 'lumière', 'traffic light': 'feu de circulation' } }, qa: {} }
    expect(flagTranslation('Check the traffic light', 'Vérifier le feu de circulation', context)).toEqual([])
    expect(flagTranslation('Check the traffic light', 'Vérifier la lumière', context)).toEqual([{ check: 'glossary', message: '"traffic light" should be "feu de circulation"' }])
    expect(flagTranslation('Check the light', 'Vérifier la lampe', context)).toEqual([{ check: 'glossary', message: '"light" should be "lumière"' }])
  })
})

describe('flagTranslation', () => {
  it('treats i18next nesting as literal text for Vue flagged review', () => {
    const context = { targetLocale: 'de', qa: {}, glossary: {} }
    expect(flagTranslation('$t(Invoice)', '$t(Invoice)', { ...context, protectVueI18nSyntax: true }))
      .toEqual([{ check: 'unchanged', message: 'same as the source' }])
    expect(flagTranslation('$t(Invoice)', '$t(Invoice)', { ...context, protectVueI18nSyntax: false })).toEqual([])
  })
  it('compares unchangedAllowlist with the detokenized source, so entries with placeholders match (#47)', () => {
    const source = '<x id="1">count</x> Dateien'
    const base = { targetLocale: 'es', glossary: {}, interpolation: { prefix: '{', suffix: '}' } }
    expect(flagTranslation(source, source, { ...base, qa: {} })).toEqual([{ check: 'unchanged', message: 'same as the source' }])
    expect(flagTranslation(source, source, { ...base, qa: { unchangedAllowlist: ['{count} Dateien'] } })).toEqual([])
  })

  it('flags encoding and script findings for the review pass, outside placeholder tokens', () => {
    const base = { targetLocale: 'cs', glossary: {} }
    expect(flagTranslation('A <x id="1">name</x> pear', 'Hruška <x id="1">name</x> 梨', { ...base, qa: {} })).toEqual([
      { check: 'script', message: 'letters of a script cs does not use: "梨"' },
    ])
    expect(flagTranslation('A <x id="1">名前</x> pear', 'Hruška <x id="1">名前</x>', { ...base, qa: {} })).toEqual([])
    expect(flagTranslation('A ripe pear', 'Zralá hruĹˇka', { ...base, qa: {} })).toEqual([
      { check: 'encoding', message: 'mis-decoded characters "Ĺˇ"' },
    ])
    expect(flagTranslation('A ripe pear', 'Zralá hruška 梨', { ...base, qa: { severity: { script: 'off' } } })).toEqual([])
  })

  it('flags Mac code page and alphabet findings for the review pass', () => {
    const base = { targetLocale: 'de', glossary: {} }
    expect(flagTranslation('Open the <x id="1">name</x> café', 'Caf√© <x id="1">name</x> √∂ffnen', { ...base, qa: {} })).toEqual([
      { check: 'encoding', message: 'mis-decoded characters "√©"' },
    ])
    expect(flagTranslation('The street is closed.', 'Die StraƟe ist gesperrt.', { ...base, qa: {} })).toEqual([
      { check: 'alphabet', message: 'letters outside the de alphabet: "StraƟe" (Ɵ)' },
    ])
    expect(flagTranslation('Ask the composer', 'Frag Dvořák', { ...base, qa: { alphabet: { allow: ['Dvořák'] } } })).toEqual([])
    expect(flagTranslation('The street is closed.', 'Die StraƟe ist gesperrt.', { ...base, qa: { severity: { alphabet: 'info' } } })).toEqual([])
  })

  it('skips checks with severity info or off', () => {
    const base = { targetLocale: 'de', glossary: {} }
    expect(flagTranslation('Open the settings page', 'Öffnen', { ...base, qa: {} })).toEqual([])
    expect(flagTranslation('Open the settings page', 'Öffnen', { ...base, qa: { severity: { length: 'warning' } } }))
      .toEqual([expect.objectContaining({ check: 'length' })])
    expect(flagTranslation('Open the settings page', 'öffnen', { ...base, qa: { severity: { capitalization: 'info' } } })).toEqual([])
  })
})

describe('flagTranslation leftover', () => {
  const sources = ['Lieferung bearbeiten', 'Die Lieferung des Krans wurde heute storniert.', 'Kran öffnen']
  const index = (glossary: Record<string, string> = {}): LeftoverIndex =>
    LeftoverIndex.build(sources.map(source => ({ source })), { sourceLocale: 'de', glossary })
  const base = { targetLocale: 'en', glossary: {}, qa: {} }

  it('flags a half-translated value at the default severity info', () => {
    expect(flagTranslation('Lieferung bearbeiten', 'Edit Lieferung', base, { index: index() }))
      .toEqual([{ check: 'leftover', message: 'source-language words: Lieferung' }])
  })

  it('does not flag a full translation, a glossary identity term, an exact echo or severity off', () => {
    expect(flagTranslation('Lieferung bearbeiten', 'Edit delivery', base, { index: index() })).toEqual([])
    expect(flagTranslation('Kran öffnen', 'Open Kran', base, { index: index({ Kran: 'Kran' }) })).toEqual([])
    expect(flagTranslation('Lieferung bearbeiten', 'Lieferung bearbeiten', base, { index: index() })
      .map(finding => finding.check)).toEqual(['unchanged'])
    expect(flagTranslation('Lieferung bearbeiten', 'Edit Lieferung', { ...base, qa: { severity: { leftover: 'off' } } }, { index: index() }))
      .toEqual([])
  })

  it('skips words most other locales keep too', () => {
    expect(flagTranslation('Lieferung bearbeiten', 'Edit Lieferung', base, {
      index: index(),
      otherTargets: ['Modifier Lieferung', 'Editar Lieferung'],
    })).toEqual([])
  })
})

describe('flagTranslation consistency signals', () => {
  const values = [
    ...[1, 2, 3].map(index => ({ id: `k${index}`, source: 'Save changes', target: { raw: 'Änderungen speichern', plain: 'Änderungen speichern' } })),
    { id: 'k4', source: 'Save changes' },
  ]
  const base = { targetLocale: 'de', glossary: {}, qa: {} }

  it('flags a minority translation as inconsistent at any severity but off', () => {
    const consistency = ConsistencyIndex.build(values)
    expect(flagTranslation('Save changes', 'Speichere Änderungen', base, undefined, { id: 'k4', consistency }))
      .toEqual([{ check: 'inconsistent', message: 'same source is translated as "Änderungen speichern" in 3 other values' }])
    expect(flagTranslation('Save changes', 'Speichere Änderungen', { ...base, qa: { severity: { inconsistent: 'off' } } }, undefined, { id: 'k4', consistency }))
      .toEqual([])
  })

  it('names the translation of the same source elsewhere for an unchanged value', () => {
    const consistency = ConsistencyIndex.build(values)
    expect(flagTranslation('Save changes', 'Save changes', base, undefined, { id: 'k4', consistency })).toEqual([
      { check: 'unchanged', message: 'same as the source; the same source is translated as "Änderungen speichern" in 3 other values' },
      { check: 'inconsistent', message: 'same source is translated as "Änderungen speichern" in 3 other values' },
    ])
  })
})

describe('checkLocale', () => {
  it('reports length as info by default; qa.severity can raise it', () => {
    const entries = [entry('Open the settings page', { key: 'settings' })]
    const outputs = new Map([['admin::settings::::', 'Öffnen']])
    expect(checkLocale(entries, outputs, ctx()).findings).toEqual([expect.objectContaining({ check: 'length', severity: 'info' })])
    expect(checkLocale(entries, outputs, ctx({ qa: { severity: { length: 'warning' } } })).findings)
      .toEqual([expect.objectContaining({ check: 'length', severity: 'warning' })])
  })

  it('reports location fields, applies severities and counts missing outputs', () => {
    const entries: TranslationEntry[] = [
      entry('Hello {name}', { key: 'greeting' }),
      entry('Customer account', { key: 'account' }),
      entry('Not translated yet', { key: 'later' }),
      entry('<raw>', { key: 'raw', isRaw: true }),
    ]
    const outputs = new Map([['admin::greeting::::', 'Hallo'], ['admin::account::::', 'Customer account'], ['admin::raw::::', '<raw>']])
    const result = checkLocale(entries, outputs, ctx({ qa: { severity: { unchanged: 'error' } } }))

    expect(result).toMatchObject({ checked: 2, missing: 1 })
    expect(result.findings).toEqual([
      expect.objectContaining({ locale: 'de', namespace: 'admin', key: 'greeting', id: 'admin::greeting::::', check: 'placeholders', severity: 'error' }),
      expect.objectContaining({ key: 'account', check: 'unchanged', severity: 'error', source: 'Customer account', target: 'Customer account' }),
    ])
    expect(checkLocale(entries, outputs, ctx({ qa: { severity: { unchanged: 'off', placeholders: 'warning' } } })).findings)
      .toEqual([expect.objectContaining({ check: 'placeholders', severity: 'warning' })])
  })
})

describe('leftoverWordCounts', () => {
  function leftover(locale: string, key: string, words: string[]): QaFinding {
    return { locale, namespace: 'admin', key, id: `admin::${key}::::`, check: 'leftover', severity: 'info', message: `source-language words: ${words.join(', ')}`, words, source: '', target: '' }
  }

  it('counts inflected forms of one word together, sorted by findings, then word', () => {
    const findings: QaFinding[] = [
      leftover('fr', 'a', ['Lieferung']),
      leftover('fr', 'b', ['Lieferungen', 'Gabel']),
      leftover('es', 'c', ['Lieferung']),
      leftover('es', 'd', ['Kran']),
      leftover('es', 'e', ['Gabeln']),
      { ...leftover('es', 'f', []), check: 'unchanged', words: undefined },
    ]
    expect(leftoverWordCounts(findings, 'de')).toEqual([
      { word: 'Lieferung', findings: 3, locales: ['es', 'fr'] },
      { word: 'Gabel', findings: 2, locales: ['es', 'fr'] },
      { word: 'Kran', findings: 1, locales: ['es'] },
    ])
  })

  it('carries the words on checkLocale findings, while the baseline fingerprint ignores them', () => {
    const entries = [entry('Lieferung bearbeiten', { key: 'edit' })]
    const outputs = new Map([['admin::edit::::', 'Modifier la Lieferung']])
    const [finding] = checkLocale(entries, outputs, ctx({ sourceLocale: 'de', targetLocale: 'fr' })).findings
    expect(finding).toMatchObject({ check: 'leftover', words: ['Lieferung'] })
    const { words: _words, ...withoutWords } = finding!
    expect(qaFindingFingerprint(finding!)).toBe(qaFindingFingerprint(withoutWords))
    expect(qaFindingFingerprint(finding!)).toBe(qaFindingFingerprint({ ...finding!, message: 'other message' }))
  })
})

describe('checkLocale inconsistent', () => {
  function locale(values: Array<[source: string, target: string, overrides?: Partial<TranslationEntry>]>, context: QaValueContext = ctx()): string[] {
    const entries = values.map(([source, , overrides], index) => entry(source, { key: `k${index}`, ...overrides }))
    const outputs = new Map(values.map(([, target], index) => [`admin::k${index}::::`, target]))
    return checkLocale(entries, outputs, context).findings
      .filter(finding => finding.check === 'inconsistent')
      .map(finding => `${finding.key} ${finding.severity}: ${finding.message}`)
  }

  it('reports the minority variant with the majority translation and its count', () => {
    expect(locale([
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Speichere Änderungen'],
    ])).toEqual(['k4 info: same source is translated as "Änderungen speichern" in 4 other values'])
  })

  it('needs a majority of at least three values and twice the variant', () => {
    expect(locale([
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Speichere Änderungen'],
      ['Save changes', 'Speichere Änderungen'],
    ])).toEqual([])
    expect(locale([
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Speichere Änderungen'],
    ])).toEqual([])
    expect(locale([
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Speichere Änderungen'],
      ['Save changes', 'Speichere Änderungen'],
    ])).toEqual([])
  })

  it('keeps values with another context, plural form or variant in separate groups', () => {
    const values: Array<[string, string, Partial<TranslationEntry>?]> = [
      ['Open', 'Öffnen', { context: 'button' }],
      ['Open', 'Öffnen', { context: 'button' }],
      ['Open', 'Öffnen', { context: 'button' }],
      ['Open', 'Offen', { context: 'status' }],
      ['Open', 'Öffnen', { pluralForm: 'other' }],
    ]
    expect(locale(values)).toEqual([])
  })

  it('counts values that differ only in case or trailing punctuation as equal', () => {
    expect(locale([
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'änderungen speichern.'],
      ['Save changes', 'Änderungen speichern!'],
      ['Save changes', ' Änderungen speichern '],
    ])).toEqual([])
  })

  it('follows minOccurrences and the severity setting', () => {
    const values: Array<[string, string]> = [
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Änderungen speichern'],
      ['Save changes', 'Speichere Änderungen'],
    ]
    expect(locale(values, ctx({ qa: { inconsistent: { minOccurrences: 2 } } }))).toEqual(['k2 info: same source is translated as "Änderungen speichern" in 2 other values'])
    expect(locale(values, ctx({ qa: { inconsistent: { minOccurrences: 2 }, severity: { inconsistent: 'warning' } } }))).toEqual(['k2 warning: same source is translated as "Änderungen speichern" in 2 other values'])
    expect(locale(values, ctx({ qa: { inconsistent: { minOccurrences: 2 }, severity: { inconsistent: 'off' } } }))).toEqual([])
  })
})

describe('checkLocale unchanged evidence', () => {
  const others = (unchanged: number, total: number): string[] => [
    ...Array.from({ length: unchanged }, () => 'Dashboard'),
    ...Array.from({ length: total - unchanged }, (_, index) => `Übersicht ${index}`),
  ]

  function unchanged(
    values: Array<[source: string, target: string]>,
    otherTargets: (id: string) => string[],
    qa: QaValueContext['qa'] = {},
  ): string[] {
    const entries = values.map(([source], index) => entry(source, { key: `k${index}` }))
    const outputs = new Map(values.map(([, target], index) => [`admin::k${index}::::`, target]))
    return checkLocale(entries, outputs, ctx({ qa, otherTargets })).findings
      .filter(finding => finding.check === 'unchanged')
      .map(finding => `${finding.key} ${finding.severity}: ${finding.message}`)
  }

  it('reports an international word kept by most other locales as info', () => {
    expect(unchanged([['Dashboard', 'Dashboard']], () => others(8, 9))).toEqual(['k0 info: same as the source (also in 8 of 9 other locales)'])
    expect(unchanged([['Dashboard', 'Dashboard']], () => others(1, 9))).toEqual(['k0 warning: same as the source'])
  })

  it('names the translation of the same source elsewhere in the locale, also when most other locales keep the value', () => {
    const values: Array<[string, string]> = [
      ...Array.from({ length: 5 }, (): [string, string] => ['Dashboard', 'Übersicht']),
      ['Dashboard', 'Dashboard'],
    ]
    expect(unchanged(values, () => others(8, 9))).toEqual(['k5 warning: same as the source; the same source is translated as "Übersicht" in 5 other values'])
  })

  it('keeps the old behaviour with fewer than three other locales, a share of 1 or an allowlisted value', () => {
    expect(unchanged([['Dashboard', 'Dashboard']], () => ['Dashboard'])).toEqual(['k0 warning: same as the source'])
    expect(unchanged([['Dashboard', 'Dashboard']], () => others(9, 9), { unchanged: { internationalShare: 1 } })).toEqual(['k0 warning: same as the source'])
    expect(unchanged([['Dashboard', 'Dashboard']], () => others(5, 9), { unchanged: { internationalShare: 0.6 } })).toEqual(['k0 warning: same as the source'])
    const values: Array<[string, string]> = [
      ...Array.from({ length: 5 }, (): [string, string] => ['Dashboard', 'Übersicht']),
      ['Dashboard', 'Dashboard'],
    ]
    expect(unchanged(values, () => others(8, 9), { unchangedAllowlist: ['Dashboard'] })).toEqual([])
  })

  it('uses the other locales with leftover off and drops the check with unchanged off', () => {
    expect(unchanged([['Dashboard', 'Dashboard']], () => others(8, 9), { severity: { leftover: 'off' } })).toEqual(['k0 info: same as the source (also in 8 of 9 other locales)'])
    expect(unchanged([['Dashboard', 'Dashboard']], () => others(8, 9), { severity: { unchanged: 'off' } })).toEqual([])
  })
})

describe('flagTranslation unchanged evidence', () => {
  it('does not flag an international word, flags an unchanged value translated elsewhere', () => {
    const tc = { targetLocale: 'de', glossary: {}, qa: {} }
    expect(flagTranslation('Dashboard', 'Dashboard', tc, undefined, { id: 'a', unchangedElsewhere: () => ({ unchanged: 4, total: 5 }) })).toEqual([])
    expect(flagTranslation('Dashboard', 'Dashboard', tc, undefined, { id: 'a', unchangedElsewhere: () => ({ unchanged: 1, total: 5 }) })).toEqual([{ check: 'unchanged', message: 'same as the source' }])
  })
})


describe('QA entry identity and selection', () => {
  it('looks up opaque ids and excludes raw and missing peers from the consistency vote', () => {
    const entries = ['a', 'b', 'c', 'd', 'e'].map(key => entry('Open folder', { key, isRaw: key === 'd' }))
    const outputs = new Map([['a', 'Öffnen'], ['b', 'Öffnen'], ['c', 'Ansehen'], ['d', 'Ansehen']])
    const context = ctx({ entryIdentity: item => item.key, qa: { inconsistent: { minOccurrences: 2 } } })
    const index = consistencyIndexForLocale(entries, outputs, context)
    expect(index.inconsistent('c', 'Ansehen')).toEqual({ translation: 'Öffnen', count: 2 })
    const scoped = checkLocale(entries, outputs, context, new Set(['c', 'd', 'e']))
    expect(scoped.checked).toBe(1)
    expect(scoped.missing).toBe(1)
    expect(scoped.findings).toContainEqual(expect.objectContaining({ id: 'c', key: 'c', check: 'inconsistent' }))
    expect(unchangedInOtherLocales(entries[0]!, ['Open folder', 'Öffnen'], context)).toEqual({ unchanged: 1, total: 2 })
  })

  it('uses custom ids for authored blanks, maximum lengths and leftover lookup', () => {
    const context = ctx({ entryIdentity: item => item.key, authoredBlankIds: new Set(['blank']),
      maxLengthValues: id => id === 'bounded' ? [{ value: '1234', maxLength: 3 }] : [] })
    expect(checkValue(entry('', { key: 'blank' }), '', context)).toEqual([])
    expect(checkValue(entry('Go', { key: 'bounded' }), 'Los', context)).toContainEqual({ check: 'max-length', message: '4 characters, limit is 3' })
    expect(checkValue(entry('Open'), '<b>Öffnen</b>', context)).toContainEqual({ check: 'placeholders', message: 'tag <b> extra; tag </b> extra' })
    const source = entry('Lieferung bearbeiten', { key: 'edit' })
    const index = leftoverIndexForLocale([source], new Map([['edit', 'Modifier la Lieferung']]), { ...context, sourceLocale: 'de', targetLocale: 'fr' })
    expect(index.find(source.value, 'Modifier la Lieferung')).toEqual(['Lieferung'])
  })
})

describe('QA report fields', () => {
  it('preserves location metadata and does not count excluded peers', () => {
    const items = [
      entry('Open {name}', { key: 'personal', pluralForm: 'few', contextVariant: 'male' }),
      entry('Go {name}', { key: 'shared' }),
      entry('Missing', { key: 'pending' }),
      entry('Raw', { key: 'raw', isRaw: true }),
    ]
    const context = ctx({ entryIdentity: item => item.key, qa: { severity: { placeholders: { de: 'warning' } } } })
    const outputs = new Map([['personal', 'Öffnen'], ['shared', 'Los']])
    const result = checkLocale(items, outputs, context, new Set(['personal', 'shared', 'raw']))
    const base = { namespace: 'admin', locale: 'de', check: 'placeholders', severity: 'warning', message: 'placeholder {name} missing' }
    expect(result).toStrictEqual({ checked: 2, missing: 0, findings: [
      { ...base, id: 'personal', key: 'personal', pluralForm: 'few', contextVariant: 'male', source: 'Open {name}', target: 'Öffnen' },
      { ...base, id: 'shared', key: 'shared', source: 'Go {name}', target: 'Los' },
    ] })
  })

  it('uses provided evidence even when the reported subset cannot produce a majority', () => {
    const context = ctx({ entryIdentity: item => item.key })
    const records = ['other1', 'other2', 'other3', 'item'].map(key => entry('Open details', { key }))
    const outputs = new Map([['other1', 'Details öffnen'], ['other2', 'Details öffnen'], ['other3', 'Details öffnen'], ['item', 'Details ansehen']])
    const consistency = consistencyIndexForLocale(records, outputs, context)
    const findings = checkLocale([records[3]!], outputs, { ...context, consistency }).findings
    expect(findings.map(finding => [finding.check, finding.message])).toEqual([['inconsistent', 'same source is translated as "Details öffnen" in 3 other values']])
  })

  it('strips protected tokens before comparing unchanged values between locales', () => {
    const sentence = entry("Open {'|'} details {user}")
    const context = ctx()
    expect(unchangedInOtherLocales(sentence, ["Open {'@'} details {person}", 'Öffne Details'], context))
      .toEqual({ unchanged: 1, total: 2 })
    expect(unchangedInOtherLocales(sentence, [], context)).toEqual({ unchanged: 0, total: 0 })
  })

  it('separates majority votes by context, gender and plural independently', () => {
    const variants: Partial<TranslationEntry>[] = [{ context: 'verb' }, { pluralForm: 'few' }, { contextVariant: 'male' }]
    for (const variant of variants) {
      const items = ['a', 'b', 'c', 'd'].map(key => entry('Open', { key, ...(key === 'd' ? variant : {}) }))
      const outputs = new Map([['a', 'Öffnen'], ['b', 'Öffnen'], ['c', 'Öffnen'], ['d', 'Offen']])
      const index = consistencyIndexForLocale(items, outputs, ctx({ entryIdentity: item => item.key }))
      expect(index.inconsistent('d', 'Offen')).toBeUndefined()
    }
  })
})

describe('QA multiset and text boundaries', () => {
  it.each<[string, string, string[]]>([
    ['{id} {id} {id}', '{id} {id}', []],
    ['@:help @:help', '@:help @:help @:help', []],
    ['<i><i>OK</i></i>', '<i>Gut</i>', ['placeholders: tag <i> missing; tag </i> missing']],
  ])('checks repeated placeholders, links and markup in %s', (source, target, issue) => {
    expect(checks(source, target).filter(line => line.startsWith('placeholders:'))).toEqual(issue)
  })

  it.each<[string, string, boolean]>([
    ['ID field', 'adresse', false],
    ['A field', 'adresse', true],
    ['… «Address»', 'adresse', true],
    ['@:help Address', 'adresse', false],
  ])('finds the leading word in %s', (source, target, report) => {
    expect(checkValue(entry(source), target, ctx()).some(finding => finding.check === 'capitalization')).toBe(report)
  })

  it('applies a one-form runtime limit to an explicitly counted message', () => {
    const context = ctx({ entryIdentity: item => item.key, countMessages: new Set(['orders.title']), pipeExpectation: () => ({ forms: 1 }) })
    expect(checks('A file', 'Datei | Dateien', context)).toContain('pipe-plurals: expected 1 plural form(s), got 2')
  })

  it('flags invented literal escapes if the output emitter has no escape rule', () => {
    const { escapeLiteral: _escapeLiteral, ...output } = vue
    expect(checks('A symbol', "Ein Zeichen {'@'}", ctx({ output }))).toContain("literal: literal {'@'} is not in the source")
  })

  it('reviews only eligible checks even when a QA-only warning is configured as an error', () => {
    const context = ctx({ qa: { severity: { control: 'error' } } })
    expect(checks('Save now', 'Jetzt  speichern', context)).toContain('control: doubled spaces')
    expect(flagTranslation('Save now', 'Jetzt  speichern', context)).toEqual([])
  })
})

describe('plural form comparisons', () => {
  function issues(source: string, target: string, context: QaValueContext = ctx()): string[] {
    return checkValue(entry(source), target, context).filter(finding => finding.check === 'plural-forms').map(finding => finding.message)
  }

  it.each([
    ['One | Many', '{count} Ding | Dinge', 'form 2 (other) lacks {count}'],
    ['None | One | Many', 'Keine | {count} Ding | Dinge', 'form 3 (other) lacks {count}'],
    ['None | One | Many', '{count} Keine | Ein Ding | Dinge', 'form 3 (other) lacks {count}'],
    ['None | One | Many', 'Keine | {first} und {last} | Dinge {first}', 'form 1 (zero) lacks {first}, {last}; form 3 (other) lacks {last}'],
  ])('labels source-mode findings for %s / %s', (source, target, message) => {
    expect(issues(source, target)).toEqual([message])
  })

  it('uses the locale categories for longer source-mode groups only when their count fits', () => {
    const source = 'A | B | C | D'
    const target = '{count} Vorm | {count} Vorm | Vorm | {count} Vorm'
    expect(issues(source, target, ctx({ targetLocale: 'sl' }))).toEqual(['form 3 (few) lacks {count}'])
    expect(issues(source, target, ctx({ targetLocale: 'de' }))).toEqual([])
  })

  it.each<[string, boolean]>([
    ['abcdefghij | abc', true],
    ['abcdefghi | abc', false],
    ['abcdefghij | abcd', false],
    ['abcde   fgh | abc', false],
    ['abcde<b></b>fgh | abc', false],
  ])('compares visible normalized length at the ten-character and ratio limits for %s', (target, report) => {
    expect(issues('One file | Other files', target).length > 0).toBe(report)
  })

  it('compares added categories with source nonzero branches independently', () => {
    const context = ctx({ sourceLocale: 'de', targetLocale: 'cs', pipePlurals: 'cldr' })
    const target = 'Nic. Hotovo. | Jeden. Hotovo. | Některé. | Další. Hotovo.'
    expect(issues('Keine. | Eine. Fertig. | Viele. Fertig.', target, context)).toEqual(['form 3 (few) has fewer sentences than form 1 (zero)'])
    expect(issues('Keine. Fertig. | Eine. | Viele. Fertig.', target, context)).toEqual([])
  })

  it('looks for content lost between Vue plural branches while treating i18next pipes as text', () => {
    const source = 'One file. Saved. | Other files. Saved.'
    const target = 'Datei. Gespeichert. | Dateien.'
    expect(issues(source, target)).toEqual(['form 2 (other) has fewer sentences than form 1 (one)'])
    expect(issues(source, target, ctx({ output: new I18nextEmitter().getInterpolationConfig() }))).toEqual([])
  })

  it('counts visible sentences through inline markup and ignores empty fragments after punctuation', () => {
    const source = 'One file. Saved. | Other files. Saved.'
    expect(issues(source, '<b>Datei.</b>Gespeichert. | Dateien.')).toEqual([
      'form 2 (other) has fewer sentences than form 1 (one)',
    ])
    expect(issues(source, 'Datei. Gespeichert. | Dateien. Gespeichert')).toEqual([])
  })

  it('does not draw per-form conclusions when the plural structure already needs repair', () => {
    const source = 'One file. Saved. | Other files. Saved.'
    const target = 'Keine. | Datei. Gespeichert. | Dateien.'
    const findings = checkValue(entry(source), target, ctx()).map(finding => finding.check)
    expect(findings).toContain('pipe-plurals')
    expect(findings).not.toContain('plural-forms')
  })
})

describe('QA evidence selection', () => {
  it('parses cached locale values using the selected runtime link syntax', () => {
    const source = [entry('Open @:help', { key: 'vue' }), entry('Open $t(help)', { key: 'i18next' })]
    const outputs = new Map([['vue', 'Öffne @:other'], ['i18next', 'Öffne $t(other)']])
    const reports = (output: QaValueContext['output']) =>
      checkLocale(source, outputs, ctx({ output, entryIdentity: item => item.key })).findings
        .filter(item => item.check === 'placeholders').map(item => item.id)
    expect(reports(vue)).toEqual(['vue'])
    expect(reports(new I18nextEmitter().getInterpolationConfig())).toEqual(['i18next'])
  })

  it('uses the same-source majority when only one of its consumers is enabled', () => {
    const records = ['a', 'b', 'c', 'd'].map(key => entry('Dashboard', { key }))
    const outputs = new Map([['a', 'Übersicht'], ['b', 'Übersicht'], ['c', 'Übersicht'], ['d', 'Dashboard']])
    const context = ctx({ entryIdentity: item => item.key })
    const report = (qa: QaValueContext['qa']) => checkLocale(records, outputs, { ...context, qa }, new Set(['d'])).findings
    expect(report({ severity: { inconsistent: 'off' } }).map(finding => finding.message))
      .toEqual(['same as the source; the same source is translated as "Übersicht" in 3 other values'])
    expect(report({ severity: { unchanged: 'off' } }).map(finding => finding.message))
      .toEqual(['same source is translated as "Übersicht" in 3 other values'])
  })

  it('respects a supplied leftover index when reporting a subset', () => {
    const entries = [entry('Lieferung bearbeiten', { key: 'edit' }), entry('Paket', { key: 'parcel' })]
    const context = ctx({ sourceLocale: 'de', targetLocale: 'fr', entryIdentity: item => item.key })
    const outputs = new Map([['edit', 'Modifier la Lieferung'], ['parcel', 'Lieferung']])
    const leftover = leftoverIndexForLocale(entries, outputs, context)
    expect(checkLocale(entries.slice(0, 1), outputs, { ...context, leftover }).findings).toEqual([])
  })

  it('counts each stem once per finding, then ranks frequency and alphabetizes ties', () => {
    const sample: QaFinding = { key: 'k', id: 'k', locale: 'fr', namespace: '', check: 'leftover', message: '', severity: 'info', source: '', target: '' }
    const findings: QaFinding[] = [
      { ...sample, words: ['Zebra', 'Lieferung', 'Lieferungen', 'Gabel'] },
      { ...sample, words: ['Lieferung'] },
      { ...sample, check: 'unchanged', words: ['Zebra'] },
      sample,
    ]
    expect(leftoverWordCounts(findings, 'de')).toEqual([
      { word: 'Lieferung', findings: 2, locales: ['fr'] },
      { word: 'Gabel', findings: 1, locales: ['fr'] },
      { word: 'Zebra', findings: 1, locales: ['fr'] },
    ])
  })
})
