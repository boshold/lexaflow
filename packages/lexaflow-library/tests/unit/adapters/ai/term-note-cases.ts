import type { TermNoteConfig } from '../../../../src/types/config.js'

/** Term note matching cases; `sent`: the terms whose note goes with a batch of these texts */
export interface TermNoteCase {
  name: string
  locale: string
  notes: Record<string, string | TermNoteConfig>
  texts: string[]
  sent: string[]
}

const LOCK = 'a lock on a door or a bike, never a castle'
const BIKE_LOCK = 'a lock for a bike, with a chain or a bar'

export const TERM_NOTE_CASES: TermNoteCase[] = [
  { name: 'term in another case', locale: 'en', notes: { Mouse: 'the pointing device' }, texts: ['Move the MOUSE'], sent: ['Mouse'] },
  { name: 'English plural', locale: 'en', notes: { Mouse: 'the pointing device' }, texts: ['Two mouses are connected'], sent: ['Mouse'] },
  { name: 'irregular plural without a form', locale: 'en', notes: { Mouse: 'the pointing device' }, texts: ['Two mice'], sent: [] },
  { name: 'irregular plural as a plain form', locale: 'en', notes: { Mouse: { note: 'the pointing device', forms: ['Mice'] } }, texts: ['Two mice'], sent: ['Mouse'] },
  { name: 'English compound without a form', locale: 'en', notes: { Mouse: 'the pointing device' }, texts: ['A mousetrap'], sent: [] },
  { name: 'English word that contains a short term', locale: 'en', notes: { Pin: 'a short metal rod' }, texts: ['Pine cones', 'Spinner'], sent: [] },
  { name: 'short term as a whole word', locale: 'en', notes: { Pin: 'a short metal rod' }, texts: ['Insert the pin'], sent: ['Pin'] },
  { name: 'German genitive', locale: 'de', notes: { Schloss: LOCK }, texts: ['Der Riegel des Schlosses'], sent: ['Schloss'] },
  { name: 'German plural in -en', locale: 'de', notes: { Kerbe: 'a notch in a board' }, texts: ['Zwei Kerben'], sent: ['Kerbe'] },
  { name: 'German -ung derivation', locale: 'de', notes: { Kerbe: 'a notch in a board' }, texts: ['Die Kerbung ist tief'], sent: [] },
  { name: 'German compound that starts with a five-letter term', locale: 'de', notes: { Kerbe: 'a notch in a board' }, texts: ['Ein Kerbholz'], sent: [] },
  { name: 'German short term with a listed ending (source side: whole word only)', locale: 'de', notes: { Ast: 'a branch of a tree' }, texts: ['Viele Asten', 'Des Astes'], sent: [] },
  { name: 'German short term with its plural as a form', locale: 'de', notes: { Ast: { note: 'a branch of a tree', forms: ['Äste'] } }, texts: ['Viele Äste'], sent: ['Ast'] },
  { name: 'short term in its own longer derivation', locale: 'en', notes: { Pin: 'a short metal rod' }, texts: ['Pinned rows', 'Two pinned mugs'], sent: [] },
  { name: 'German umlaut plural without a form', locale: 'de', notes: { Schloss: LOCK }, texts: ['Zwei Schlösser'], sent: [] },
  { name: 'German umlaut plural as a plain form, inflected', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['Schlösser'] } }, texts: ['Mit zwei Schlössern'], sent: ['Schloss'] },
  { name: 'head-noun compound without a form', locale: 'de', notes: { Schloss: LOCK }, texts: ['Das Türschloss klemmt'], sent: [] },
  { name: 'head-noun compound as a plain form', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['Türschloss'] } }, texts: ['Das Türschloss klemmt', 'Ein Fahrradschloss'], sent: ['Schloss'] },
  { name: 'head-noun compound with *', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['*schloss'] } }, texts: ['Ein Fahrradschloss'], sent: ['Schloss'] },
  { name: 'inflected head-noun compound with *', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['*schloss'] } }, texts: ['Der Riegel des Türschlosses'], sent: ['Schloss'] },
  { name: '* form needs a longer word', locale: 'de', notes: { Kerbe: { note: 'a notch in a board', forms: ['*schloss'] } }, texts: ['Das Schloss'], sent: [] },
  { name: 'prefix form', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['Schloss*'] } }, texts: ['Die Schlossfalle'], sent: ['Schloss'] },
  { name: 'prefix form in a word that only contains it', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['Schloss*'] } }, texts: ['Das Türschloss'], sent: [] },
  { name: 'one note for several forms', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['*schloss', 'Schlösser'] } }, texts: ['Das Türschloss und zwei Schlösser', 'Ein Schloss'], sent: ['Schloss'] },
  { name: 'longest match: a compound with its own note', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['*schloss'] }, Fahrradschloss: BIKE_LOCK }, texts: ['Ein Fahrradschloss'], sent: ['Fahrradschloss'] },
  { name: 'longest match: the shorter term elsewhere in the batch', locale: 'de', notes: { Schloss: { note: LOCK, forms: ['*schloss'] }, Fahrradschloss: BIKE_LOCK }, texts: ['Ein Fahrradschloss', 'Das Türschloss'], sent: ['Fahrradschloss', 'Schloss'] },
  { name: 'longest match: two-word term covers a one-word term', locale: 'en', notes: { Mouse: 'the pointing device', 'Mouse pad': 'the mat under the pointing device' }, texts: ['Clean the mouse pads'], sent: ['Mouse pad'] },
  { name: 'Slavic fleeting vowel', locale: 'cs', notes: { hrnek: 'a mug for hot drinks' }, texts: ['Bez hrnku'], sent: ['hrnek'] },
]
