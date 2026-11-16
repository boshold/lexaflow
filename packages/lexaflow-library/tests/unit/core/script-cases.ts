import type { LocaleList } from '../../../src/types/qa.js'

/** `script` cases in both directions; `reported`: the finding message, `null` for no finding */
export interface ScriptCase {
  name: string
  locale: string
  source: string
  target: string
  allow?: LocaleList
  reported: string | null
}

export const SCRIPT_CASES: ScriptCase[] = [
  { name: 'Han in a Czech text', locale: 'cs', source: 'A ripe pear', target: 'Zralá hruška 梨', reported: 'letters of a script cs does not use: "梨"' },
  { name: 'Cyrillic letter in a Latin word', locale: 'cs', source: 'A small café', target: 'Útulná cаfé', reported: 'letters of a script cs does not use: "cаfé"' },
  { name: 'Hiragana in a German text', locale: 'de', source: 'A tall tree', target: 'Ein hoher Baum です', reported: 'letters of a script de does not use: "です"' },
  { name: 'Hangul in a French text', locale: 'fr', source: 'A pink cloud', target: 'Un nuage rose 구름', reported: 'letters of a script fr does not use: "구름"' },
  { name: 'Hebrew in an English text', locale: 'en', source: 'A quiet river', target: 'A quiet river נהר', reported: 'letters of a script en does not use: "נהר"' },
  { name: 'Arabic in a Polish text', locale: 'pl', source: 'A green meadow', target: 'Zielona łąka مرج', reported: 'letters of a script pl does not use: "مرج"' },
  { name: 'Greek letter in a Russian text', locale: 'ru', source: 'The angle of the roof', target: 'Угол α крыши', reported: 'letters of a script ru does not use: "α"' },
  { name: 'Latin letter in a Russian word', locale: 'ru', source: 'Hello neighbour', target: 'Пpивет сосед', reported: 'Latin and Cyrillic letters in one word: "Пpивет"' },
  { name: 'Latin x between Cyrillic size letters', locale: 'ru', source: 'Chest AxBxC', target: 'Сундук ЛxМxН', reported: 'Latin and Cyrillic letters in one word: "ЛxМxН"' },
  { name: 'Latin word in a Russian text', locale: 'ru', source: 'A song by Queen', target: 'Песня группы Queen', reported: null },
  { name: 'Latin word in a Greek text', locale: 'el', source: 'A song by Queen', target: 'Ένα τραγούδι των Queen', reported: null },
  { name: 'word of the source', locale: 'de', source: 'Kyoto (京都)', target: 'Kioto (京都)', reported: null },
  { name: 'mixed word of the source', locale: 'ru', source: 'Chest ЛxМxН', target: 'Сундук ЛxМxН', reported: null },
  { name: 'letter in the allow list for every locale', locale: 'de', source: 'The angle of the roof', target: 'Dachwinkel α', allow: { '*': ['α'] }, reported: null },
  { name: 'word in the allow list of the locale', locale: 'ru', source: 'Chest AxBxC', target: 'Сундук ЛxМxН', allow: { ru: ['ЛxМxН'] }, reported: null },
  { name: 'allow list of another locale', locale: 'de', source: 'The angle of the roof', target: 'Dachwinkel α', allow: { fr: ['α'] }, reported: 'letters of a script de does not use: "α"' },
  { name: 'Japanese text', locale: 'ja', source: 'The cat is sleeping.', target: '猫が寝ています。', reported: null },
  { name: 'Korean text with Hanja', locale: 'ko', source: 'A quiet river', target: '조용한 江', reported: null },
  { name: 'Simplified Chinese text', locale: 'zh', source: 'A ripe pear', target: '成熟的梨', reported: null },
  { name: 'Traditional Chinese text', locale: 'zh-TW', source: 'A quiet river', target: '寧靜的河流', reported: null },
  { name: 'Arabic text', locale: 'ar', source: 'A ripe pear', target: 'كمثرى ناضجة', reported: null },
  { name: 'Serbian in Cyrillic', locale: 'sr', source: 'A quiet river', target: 'Тиха река', reported: null },
  { name: 'Cyrillic in Serbian in Latin script', locale: 'sr-Latn', source: 'A quiet river', target: 'Tiha река', reported: 'letters of a script sr-Latn does not use: "река"' },
  { name: 'Han inside a placeholder', locale: 'de', source: 'A tree {名前}', target: 'Ein Baum {名前}', reported: null },
]
