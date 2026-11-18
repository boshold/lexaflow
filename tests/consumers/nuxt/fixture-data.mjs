import assert from 'node:assert/strict'

export const counts = [0, 1, 2, 5, 22, 0.5, 1.5]
const sourceTemplates = [
  'Hallo {{name}}, willkommen bei {{name}}.', "Kontakt team{'@'}moonbeam.test {'|'} {'{'}code{'}'}",
  'Öffne @:workshop.title', "Siehe @.upper:workshop.title und @:{'workshop.title'}",
  'Gemeinsame Ebene', 'Werkstatt Ebene', 'Deutsche Region', 'Papierwerkstatt',
  'Hallo {{name}}, öffne {{link}}.', 'Keine Nachrichten für {{name}}', '{{count}} Nachricht für {{name}}', '{{count}} Nachrichten für {{name}}',
  'Keine Blätter', '{{count}} Blatt', '{{count}} Blätter', 'Keine Auswahl', '{{amount}} Auswahl', '{{amount}} Auswahlen',
  '{{count}} männliches Teammitglied', '{{count}} männliche Teammitglieder', '{{count}} weibliches Teammitglied', '{{count}} weibliche Teammitglieder',
  '{{count}} Teammitglied', '{{count}} Teammitglieder', 'Anzeigename', 'Papier wählen', 'Form falten', 'Kante glätten', 'Noch einmal prüfen', 'Fach null', 'Fach eins',
]
const templateSyntax = /@(?:\.\w+)?:\{'[^']*'\}|@(?:\.\w+)?:[\w.-]+|\{\{[\w ]+\}\}|\{'[^']*'\}/g
const tokenSyntax = /<x id="\d+">[\s\S]*?<\/x>/g
const knownSources = new Set(sourceTemplates.map(value => value.replace(templateSyntax, '#')))

function pluralNoun(category, forms) {
  const value = forms[category ?? 'other'] ?? forms.other
  assert.equal(typeof value, 'string')
  return value
}

function translateText(text, locale) {
  assert.ok(knownSources.has(text.value.replace(tokenSyntax, '#')), `Unknown fixture source key: ${text.key}`)
  const polish = locale === 'pl'
  const form = text.pluralForm ?? 'other'
  const nouns = polish ? {
    sheet: pluralNoun(form, { one: 'arkusz', few: 'arkusze', many: 'arkuszy', other: 'arkusza' }),
    amount: pluralNoun(form, { one: 'wybór', few: 'wybory', many: 'wyborów', other: 'wyboru' }),
    male: pluralNoun(form, { one: 'projektant', few: 'projektanci', many: 'projektantów', other: 'projektanta' }),
    female: pluralNoun(form, { one: 'projektantka', few: 'projektantki', many: 'projektantek', other: 'projektantki' }),
    neutral: pluralNoun(form, { one: 'osoba w zespole', few: 'osoby w zespole', many: 'osób w zespole', other: 'osoby w zespole' }),
    message: pluralNoun(form, { one: 'wiadomość', few: 'wiadomości', many: 'wiadomości', other: 'wiadomości' }),
  } : {
    sheet: form === 'one' ? 'sheet' : 'sheets', amount: form === 'one' ? 'selection' : 'selections',
    male: form === 'one' ? 'male designer' : 'male designers', female: form === 'one' ? 'female designer' : 'female designers',
    neutral: form === 'one' ? 'team member' : 'team members', message: form === 'one' ? 'message' : 'messages',
  }
  const replacements = [
    ['Keine Nachrichten für ', polish ? 'Brak wiadomości dla ' : 'No messages for '],
    [' Nachrichten für ', ` ${nouns.message}${polish ? ' dla ' : ' for '}`],
    [' Nachricht für ', ` ${nouns.message}${polish ? ' dla ' : ' for '}`],
    ['männliche Teammitglieder', nouns.male], ['männliches Teammitglied', nouns.male],
    ['weibliche Teammitglieder', nouns.female], ['weibliches Teammitglied', nouns.female],
    ['Teammitglieder', nouns.neutral], ['Teammitglied', nouns.neutral],
    ['Keine Blätter', polish ? 'Brak arkuszy' : 'No sheets'], [' Blätter', ` ${nouns.sheet}`], [' Blatt', ` ${nouns.sheet}`],
    ['Keine Auswahl', polish ? 'Brak wyborów' : 'No selections'], [' Auswahlen', ` ${nouns.amount}`], [' Auswahl', ` ${nouns.amount}`],
    ['Papierwerkstatt', polish ? 'Pracownia papieru' : 'Paper workshop'],
    ['Gemeinsame Ebene', polish ? 'Warstwa wspólna' : 'Common layer'], ['Werkstatt Ebene', polish ? 'Warstwa warsztatu' : 'Workshop layer'],
    ['Deutsche Region', polish ? 'Polski region' : locale === 'en-GB' ? 'British region' : 'English region'],
    ['Kontakt team', polish ? 'Kontakt zespół' : 'Contact team'], ['Hallo ', polish ? 'Witaj ' : 'Hello '],
    [', willkommen bei ', polish ? ', witaj w ' : ', welcome to '], [', öffne ', polish ? ', otwórz ' : ', open '],
    ['Öffne ', polish ? 'Otwórz ' : 'Open '], ['Siehe ', polish ? 'Zobacz ' : 'See '], [' und ', polish ? ' i ' : ' and '],
    ['Anzeigename', polish ? 'Nazwa wyświetlana' : 'Display name'], ['Papier wählen', polish ? 'Wybierz papier' : 'Choose paper'],
    ['Form falten', polish ? 'Złóż kształt' : 'Fold shape'], ['Kante glätten', polish ? 'Wygładź krawędź' : 'Smooth edge'],
    ['Noch einmal prüfen', polish ? 'Sprawdź ponownie' : 'Check again'], ['Fach null', polish ? 'Schowek zero' : 'Tray zero'], ['Fach eins', polish ? 'Schowek jeden' : 'Tray one'],
  ]
  return replacements.reduce((value, [source, target]) => value.replaceAll(source, target), text.value)
}

export const fixtureAdapter = {
  name: 'nuxt-consumer-fake',
  capabilities: { pluralGeneration: true, usage: true },
  validateConfig() {},
  async checkStatus() { return { available: true } },
  async translateBatch(request) {
    assert.equal(request.sourceLocale, 'de')
    assert.ok(['en', 'pl', 'en-GB'].includes(request.targetLocale))
    return {
      translations: request.texts.map(text => ({ id: text.id, translatedValue: translateText(text, request.targetLocale) })),
      usage: { requests: 1, inputTokens: 7, outputTokens: 3, costUsd: 0, paidEquivalentUsd: null, model: 'nuxt-consumer-fake', billing: 'free' },
    }
  },
}

export const expectedByLocale = {
  de: {
    brand: 'Moonbeam', welcome: 'Hallo Ada, willkommen bei Ada.', symbols: 'Kontakt team@moonbeam.test | {code}', workshopTitle: 'Papierwerkstatt',
    linkedWorkshop: 'Öffne Papierwerkstatt', quotedWorkshop: 'Siehe PAPIERWERKSTATT und Papierwerkstatt', overlay: 'Werkstatt Ebene', region: 'Deutsche Region',
    profileName: 'Anzeigename', steps: ['Papier wählen', 'Form falten', 'Kante glätten', 'Noch einmal prüfen'], numericKeys: ['Fach null', 'Fach eins'],
    slotLink: 'Papierwerkstatt', slot: 'Hallo Ada, öffne Papierwerkstatt.',
    sheets: ['Keine Blätter', '1 Blatt', '2 Blätter', '5 Blätter', '22 Blätter', '0.5 Blätter', '1.5 Blätter'],
    amount: ['Keine Auswahl', '1 Auswahl', '2 Auswahlen', '5 Auswahlen', '22 Auswahlen', '0.5 Auswahlen', '1.5 Auswahlen'],
    female: ['0 weibliche Teammitglieder', '1 weibliches Teammitglied', '2 weibliche Teammitglieder', '5 weibliche Teammitglieder', '22 weibliche Teammitglieder', '0.5 weibliche Teammitglieder', '1.5 weibliche Teammitglieder'],
    slotPlural: ['Keine Nachrichten für Ada', '1 Nachricht für Ada', '2 Nachrichten für Ada', '5 Nachrichten für Ada', '22 Nachrichten für Ada', '0.5 Nachrichten für Ada', '1.5 Nachrichten für Ada'],
  },
  en: {
    brand: 'Moonbeam', welcome: 'Hello Ada, welcome to Ada.', symbols: 'Contact team@moonbeam.test | {code}', workshopTitle: 'Paper workshop',
    linkedWorkshop: 'Open Paper workshop', quotedWorkshop: 'See PAPER WORKSHOP and Paper workshop', overlay: 'Workshop layer', region: 'English region',
    profileName: 'Display name', steps: ['Choose paper', 'Fold shape', 'Smooth edge', 'Check again'], numericKeys: ['Tray zero', 'Tray one'],
    slotLink: 'Paper workshop', slot: 'Hello Ada, open Paper workshop.',
    sheets: ['No sheets', '1 sheet', '2 sheets', '5 sheets', '22 sheets', '0.5 sheets', '1.5 sheets'],
    amount: ['No selections', '1 selection', '2 selections', '5 selections', '22 selections', '0.5 selections', '1.5 selections'],
    female: ['0 female designers', '1 female designer', '2 female designers', '5 female designers', '22 female designers', '0.5 female designers', '1.5 female designers'],
    slotPlural: ['No messages for Ada', '1 message for Ada', '2 messages for Ada', '5 messages for Ada', '22 messages for Ada', '0.5 messages for Ada', '1.5 messages for Ada'],
  },
  pl: {
    brand: 'Moonbeam', welcome: 'Witaj Ada, witaj w Ada.', symbols: 'Kontakt zespół@moonbeam.test | {code}', workshopTitle: 'Pracownia papieru',
    linkedWorkshop: 'Otwórz Pracownia papieru', quotedWorkshop: 'Zobacz PRACOWNIA PAPIERU i Pracownia papieru', overlay: 'Warstwa warsztatu', region: 'Polski region',
    profileName: 'Nazwa wyświetlana', steps: ['Wybierz papier', 'Złóż kształt', 'Wygładź krawędź', 'Sprawdź ponownie'], numericKeys: ['Schowek zero', 'Schowek jeden'],
    slotLink: 'Pracownia papieru', slot: 'Witaj Ada, otwórz Pracownia papieru.',
    sheets: ['Brak arkuszy', '1 arkusz', '2 arkusze', '5 arkuszy', '22 arkusze', '0.5 arkusza', '1.5 arkusza'],
    amount: ['Brak wyborów', '1 wybór', '2 wybory', '5 wyborów', '22 wybory', '0.5 wyboru', '1.5 wyboru'],
    female: ['0 projektantek', '1 projektantka', '2 projektantki', '5 projektantek', '22 projektantki', '0.5 projektantki', '1.5 projektantki'],
    slotPlural: ['Brak wiadomości dla Ada', '1 wiadomość dla Ada', '2 wiadomości dla Ada', '5 wiadomości dla Ada', '22 wiadomości dla Ada', '0.5 wiadomości dla Ada', '1.5 wiadomości dla Ada'],
  },
}
