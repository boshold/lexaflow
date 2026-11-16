import type { PluralForm } from '../../../src/types/entry.js'

/** Cases from the review rounds of the plural-forms check, in both directions (`report`: a plural-forms finding is expected) */
export const PLURAL_FORMS_CASES: Array<{ name: string; sourceLocale: string; source: string; targetLocale: string; target: string; pluralForms?: Record<string, PluralForm[]>; report: boolean }> = [
  { name: 'en one written as a number', sourceLocale: 'de', source: '{count} Datei | {count} Dateien', targetLocale: 'en', target: '1 song | {count} songs', report: false },
  { name: 'cs one written as a word', sourceLocale: 'de', source: '{count} Datei | {count} Dateien', targetLocale: 'cs', target: 'jedna píseň | {count} písně | {count} písní', report: false },
  { name: 'en short zero form', sourceLocale: 'de', source: 'Kein Lied | {count} Lied gewählt | {count} Lieder gewählt', targetLocale: 'en', target: 'None | {count} song chosen | {count} songs chosen', report: false },
  { name: 'alternative texts, en', sourceLocale: 'de', source: 'Erster Text | Zweiter Text {id}', targetLocale: 'en', target: 'First text | Second text {id}', report: false },
  { name: 'alternative texts, cs', sourceLocale: 'de', source: 'Erster Text | Zweiter Text {id}', targetLocale: 'cs', target: 'První text | Druhý text {id} | Druhý text {id}', report: false },
  { name: 'dash zero form, en', sourceLocale: 'de', source: '– | {count} Stunde | {count} Stunden (gesamt)', targetLocale: 'en', target: '– | {count} hour | {count} hours (total)', report: false },
  { name: 'dash zero form, ru', sourceLocale: 'de', source: '– | {count} Stunde | {count} Stunden (gesamt)', targetLocale: 'ru', target: '– | {count} час | {count} часа | {count} часов (всего)', report: false },
  { name: 'fr with a zero form', sourceLocale: 'de', source: 'Kein Lied | Ein Lied | {n} Lieder', targetLocale: 'fr', target: 'Aucune chanson | Une chanson | {n} chansons', report: false },
  { name: 'cs override zero | one | other', sourceLocale: 'de', source: '{count} Datei | {count} Dateien', targetLocale: 'cs', target: 'Žádná píseň | Jedna píseň | {count} písní', pluralForms: { cs: ['zero', 'one', 'other'] }, report: false },
  { name: 'ar zero, one and two without the count, short forms', sourceLocale: 'de', source: '{count} Datei | {count} Dateien', targetLocale: 'ar', target: 'لا ملفات | ملف واحد | ملفان | {count} ملفات | {count} ملفًا | {count} ملف', report: false },
  { name: 'source with a lead sentence, target keeps it', sourceLocale: 'de', source: 'Fertig. {count} Datei. | Fertig. {count} Dateien.', targetLocale: 'en', target: 'Done. {count} file. | Done. {count} files.', report: false },
  { name: 'known limit: target other lost a sentence next to a short source one', sourceLocale: 'de', source: 'Ein Lied | {count} Lieder gewählt. Mix läuft schon.', targetLocale: 'en', target: 'One song | {count} songs chosen.', report: false },
  { name: 'target lost the lead sentence', sourceLocale: 'de', source: 'Fertig. {count} Datei. | Fertig. {count} Dateien.', targetLocale: 'en', target: 'Done. {count} file. | {count} files.', report: true },
  { name: 'ru one without the count', sourceLocale: 'de', source: '{count} Datei | {count} Dateien', targetLocale: 'ru', target: 'одна песня | {count} песни | {count} песен', report: true },
  { name: 'cs other much shorter and without a placeholder', sourceLocale: 'de', source: '{count} Lied im Album {album} | {count} Lieder im Album {album}', targetLocale: 'cs', target: '{count} píseň v albu {album} | {count} písně v albu {album} | {count} x', report: true },
  { name: 'alternative texts, cs other without the placeholder', sourceLocale: 'de', source: 'Erster Text | Zweiter Text {id}', targetLocale: 'cs', target: '{id} první | {id} druhý | druhý', report: true },
  { name: 'fr one without the count and without a zero form', sourceLocale: 'de', source: '{n} Lied | {n} Lieder', targetLocale: 'fr', target: 'Une chanson | {n} chansons', report: true },
  { name: 'ru one without the count, source "Bis 1 Woche"', sourceLocale: 'de', source: 'Bis 1 Woche | Bis {n} Wochen', targetLocale: 'ru', target: 'до одной недели | до {n} недель | до {n} недель', report: true },
  { name: 'ru one without the count, source "1 Notiz"', sourceLocale: 'de', source: '1 Notiz | {count} Notizen', targetLocale: 'ru', target: 'одна заметка | {count} заметки | {count} заметок', report: true },
  { name: 'ru one without the count, source "einer Notiz"', sourceLocale: 'de', source: 'einer Notiz | {count} Notizen', targetLocale: 'ru', target: 'одной заметке | {count} заметках | {count} заметках', report: true },
  { name: 'ru many without the count', sourceLocale: 'de', source: '1 Datei | {count} Dateien', targetLocale: 'ru', target: '1 песня | {count} песни | песен', report: true },
  { name: 'lv CLDR zero without the count', sourceLocale: 'de', source: '{count} Datei | {count} Dateien', targetLocale: 'lv', target: 'dziesmas | {count} dziesma | {count} dziesmas', report: true },
]
