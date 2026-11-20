import type { LocaleList } from '../../../src/types/qa.js'

/** `alphabet` cases in both directions; `reported`: the finding message, `null` for no finding */
export interface AlphabetCase {
  name: string
  locale: string
  /** Default: an English source without the target's words */
  source?: string
  target: string
  allow?: LocaleList
  reported: string | null
}

export const ALPHABET_CASES: AlphabetCase[] = [
  { name: 'look-alike from Latin Extended-B', locale: 'de', target: 'Die StraƟe ist gesperrt.', reported: 'letters outside the de alphabet: "StraƟe" (Ɵ)' },
  { name: 'two-character garble of no single code page', locale: 'fr', target: 'Le maÃŪtre arrive.', reported: 'letters outside the fr alphabet: "maÃŪtre" (Ū)' },
  { name: 'look-alike from Latin Extended Additional', locale: 'es', target: 'La caḿara está lista.', reported: 'letters outside the es alphabet: "caḿara" (ḿ)' },
  { name: 'look-alike from IPA Extensions', locale: 'en', target: 'Open the ɡate.', reported: 'letters outside the en alphabet: "ɡate" (ɡ)' },
  { name: 'Latin Extended-A letter in an English word', locale: 'en', target: 'The ćat sleeps.', reported: 'letters outside the en alphabet: "ćat" (ć)' },
  { name: 'Polish letter in a Czech word', locale: 'cs', target: 'Malý kůń', reported: 'letters outside the cs alphabet: "kůń" (ń)' },
  { name: 'Czech letter in a Polish word', locale: 'pl', target: 'Mały koť', reported: 'letters outside the pl alphabet: "koť" (ť)' },
  { name: 'Romanian look-alike from Latin Extended-B', locale: 'ro', target: 'Școala ǎ început.', reported: 'letters outside the ro alphabet: "ǎ" (ǎ)' },
  { name: 'Turkish look-alike of ğ', locale: 'tr', target: 'Bir şey çok ǧüzel', reported: 'letters outside the tr alphabet: "ǧüzel" (ǧ)' },
  { name: 'Hungarian look-alike of ő', locale: 'hu', target: 'A kőnyv itt van, a tǒll ott.', reported: 'letters outside the hu alphabet: "tǒll" (ǒ)' },
  { name: 'Latvian look-alike', locale: 'lv', target: 'Labrīt, ķaķis guļ uz ǧultas.', reported: 'letters outside the lv alphabet: "ǧultas" (ǧ)' },
  { name: 'Lithuanian look-alike', locale: 'lt', target: 'Ąžuolas auga prie ȩžero.', reported: 'letters outside the lt alphabet: "ȩžero" (ȩ)' },
  { name: 'Swedish look-alike of å', locale: 'sv', target: 'Vi ses på ǻngen.', reported: 'letters outside the sv alphabet: "ǻngen" (ǻ)' },
  { name: 'Serbian Latin look-alike of đ', locale: 'sr-Latn', target: 'Đak čita ɖnevnik.', reported: 'letters outside the sr-Latn alphabet: "ɖnevnik" (ɖ)' },
  { name: 'Cyrillic letter outside the Russian alphabet', locale: 'ru', target: 'Тихий доҗик у реки.', reported: 'letters outside the ru alphabet: "доҗик" (җ)' },
  { name: 'Cyrillic letter outside the Ukrainian alphabet', locale: 'uk', target: 'Тихий будиҷок біля річки.', reported: 'letters outside the uk alphabet: "будиҷок" (ҷ)' },
  { name: 'Cyrillic letter outside the Bulgarian alphabet', locale: 'bg', target: 'Тиха ѫека', reported: 'letters outside the bg alphabet: "ѫека" (ѫ)' },
  { name: 'Russian letters in a Ukrainian text', locale: 'uk', target: 'Ви бачили эти сырі дні?', reported: 'letters outside the uk alphabet: "эти" (э), "сырі" (ы)' },
  { name: 'Ukrainian letter in a Russian text', locale: 'ru', target: 'Свежая їжа', reported: 'letters outside the ru alphabet: "їжа" (ї)' },
  { name: 'Russian letter in a Bulgarian text', locale: 'bg', target: 'Малък сыр', reported: 'letters outside the bg alphabet: "сыр" (ы)' },
  { name: 'Russian letter in a Belarusian text', locale: 'be', target: 'Добры плащ', reported: 'letters outside the be alphabet: "плащ" (щ)' },
  { name: 'Russian letter in a Serbian Cyrillic text', locale: 'sr-Cyrl', target: 'Добар дань', reported: 'letters outside the sr-Cyrl alphabet: "дань" (ь)' },
  { name: 'Russian letters stay in a Kazakh text', locale: 'kk', target: 'Жаңа объект, эра', reported: null },
  { name: 'sharp s in Swiss German', locale: 'de-CH', target: 'Die Strasse und der Fuß', reported: 'letters outside the de-CH alphabet: "Fuß" (ß)' },
  { name: 'sharp s in Liechtenstein German, lower-case region', locale: 'de-li', target: 'Der Fuß', reported: 'letters outside the de-li alphabet: "Fuß" (ß)' },
  { name: 'sharp s in Austrian German', locale: 'de-AT', target: 'Die Straße', reported: null },
  { name: 'sharp s of a source name in Swiss German', locale: 'de-CH', source: 'Order from Weiß AG', target: 'Bestellung von Weiß AG', reported: null },
  { name: 'Latin Extended-B letter in a Russian text', locale: 'ru', target: 'Песня группы Ǫueen', reported: 'letters outside the ru alphabet: "Ǫueen" (Ǫ)' },
  { name: 'Greek letter outside the modern alphabet', locale: 'el', target: 'Καλημέϱα σε όλους.', reported: 'letters outside the el alphabet: "Καλημέϱα" (ϱ)' },
  { name: 'several words with several letters', locale: 'de', target: 'Ǥroße StraƟe, kleine ǤaƟƟe', reported: 'letters outside the de alphabet: "Ǥroße" (Ǥ), "StraƟe" (Ɵ), "ǤaƟƟe" (Ǥ Ɵ)' },
  { name: 'capital sharp s, de', locale: 'de', target: 'GROẞE STRAẞE', reported: null },
  { name: 'ij ligature, nl', locale: 'nl', target: 'Ĳsselmeer en ĳs', reported: null },
  { name: 'capital sharp s outside German, nl', locale: 'nl', target: 'GROẞ', reported: 'letters outside the nl alphabet: "GROẞ" (ẞ)' },
  { name: 'garbled word shown whole with its symbols', locale: 'de', target: 'Die T≈Ŕr (Ō√ffnen).', reported: 'letters outside the de alphabet: "T≈Ŕr" (Ŕ), "Ō√ffnen" (Ō)' },
  { name: 'punctuation around a word is not shown', locale: 'en', target: 'Open the “ɡate”, please.', reported: 'letters outside the en alphabet: "ɡate" (ɡ)' },
  { name: 'decomposed letters of the alphabet', locale: 'de', target: 'Grüße aus Köln', reported: null },
  { name: 'Latin-1 loanwords and names in German', locale: 'de', target: 'Café, Crème brûlée, Señor Muñoz und Smørrebrød', reported: null },
  { name: 'Latin-1 names in Polish', locale: 'pl', target: 'Pani Müller i pan García piją café au lait.', reported: null },
  { name: 'name of the source', locale: 'de', source: 'Ask Dvořák', target: 'Frag Dvořák', reported: null },
  { name: 'name of the source in another case', locale: 'de', source: 'ŁÓDŹ office', target: 'Büro Łódź', reported: null },
  { name: 'name outside the alphabet and not in the source', locale: 'de', source: 'Ask the composer', target: 'Frag Dvořák', reported: 'letters outside the de alphabet: "Dvořák" (ř)' },
  { name: 'word in the allow list of the locale', locale: 'de', source: 'Ask the composer', target: 'Frag Dvořák', allow: { de: ['Dvořák'] }, reported: null },
  { name: 'letter in the allow list for every locale', locale: 'en', source: 'Visit the city', target: 'Visit Łódź and Kraków', allow: { '*': ['ł', 'Ł', 'ź'] }, reported: null },
  { name: 'allow list entry in another letter case', locale: 'de', source: 'Ask the composer', target: 'Frag DVOŘÁK', allow: { de: ['Dvořák'] }, reported: null },
  { name: 'allow list of another locale', locale: 'de', source: 'Ask the composer', target: 'Frag Dvořák', allow: { fr: ['Dvořák'] }, reported: 'letters outside the de alphabet: "Dvořák" (ř)' },
  { name: 'foreign script is left to the script check', locale: 'de', target: 'Ein hoher Baum です und cаfé', reported: null },
  { name: 'Latin word in a Greek text', locale: 'el', target: 'Ένα τραγούδι των Queen', reported: null },
  { name: 'Serbian in Cyrillic', locale: 'sr', target: 'Ђак је донео књигу.', reported: null },
  { name: 'Kazakh letters', locale: 'kk', target: 'Қазақ тілі әдемі, Өскемен.', reported: null },
  { name: 'Vietnamese is not checked', locale: 'vi', target: 'Tiếng Việt có nhiều dấu: ǎ ḿ', reported: null },
  { name: 'Japanese is not checked', locale: 'ja', target: '猫が寝ています ǎ', reported: null },
]

/**
 * Invented mixed corpus per locale: names and loanwords as translations really contain them. Names outside the
 * Latin-1 range also appear in the source, as they do in real values. None may have an `alphabet` or `encoding` finding.
 */
export const MIXED_CORPUS: Record<string, Array<{ source: string; target: string }>> = {
  de: [
    { source: 'José orders a café au lait.', target: 'José bestellt einen Café au Lait.' },
    { source: 'The Crème brûlée from Señora Núñez', target: 'Die Crème brûlée von Señora Núñez' },
    { source: 'Concert: Dvořák and Janáček', target: 'Konzert: Dvořák und Janáček' },
    { source: 'Ship to Łódź, Poland', target: 'Versand nach Łódź, Polen' },
    { source: 'Meeting with Ms Øvergård in Århus', target: 'Treffen mit Frau Øvergård in Århus' },
    { source: 'Employee of the month: Zoë Brontë', target: 'Mitarbeiterin des Monats: Zoë Brontë' },
    { source: 'Smørrebrød and Glögg for everyone', target: 'Smørrebrød und Glögg für alle' },
    { source: 'Hotel in Kraków, near the Wisła', target: 'Hotel in Kraków, nahe der Wisła' },
    { source: 'Résumé uploaded', target: 'Lebenslauf (Résumé) hochgeladen' },
    { source: 'A naïve façade', target: 'Eine naive Fassade à la carte' },
  ],
  fr: [
    { source: 'Order from Müller GmbH', target: 'Commande de Müller GmbH' },
    { source: 'Recipe: Sauerbraten with Spätzle', target: 'Recette : Sauerbraten aux Spätzle' },
    { source: 'Office in Gdańsk', target: 'Bureau à Gdańsk' },
    { source: 'Trip to Reykjavík with Þóra', target: 'Voyage à Reykjavík avec Þóra' },
    { source: 'Smørrebrød for lunch', target: 'Smørrebrød au déjeuner' },
    { source: 'The œuvre of Antonín Dvořák', target: 'L’œuvre d’Antonín Dvořák' },
    { source: 'Flight to São Paulo', target: 'Vol pour São Paulo' },
    { source: 'Café with Señor Peña', target: 'Café avec Señor Peña' },
    { source: 'Haÿ-les-Roses office', target: 'Bureau de L’Haÿ-les-Roses' },
    { source: 'A street in İstanbul', target: 'Une rue d’İstanbul' },
  ],
  es: [
    { source: 'Visit to Köln and Düsseldorf', target: 'Visita a Köln y Düsseldorf' },
    { source: 'Reservation for Ms Łukasik', target: 'Reserva para la Sra. Łukasik' },
    { source: 'A crème brûlée and a café', target: 'Una crème brûlée y un café' },
    { source: 'Shipment to Brașov', target: 'Envío a Brașov' },
    { source: 'Smørrebrød and Smörgåsbord', target: 'Smørrebrød y Smörgåsbord' },
    { source: 'Concert by Björk', target: 'Concierto de Björk' },
  ],
  pl: [
    { source: 'Order from Müller', target: 'Zamówienie od Müllera' },
    { source: 'Café in Paris', target: 'Kawiarnia (café) w Paryżu' },
    { source: 'Ticket to Košice', target: 'Bilet do Košice' },
    { source: 'A word from Dvořák', target: 'Słowo od Dvořák' },
    { source: 'Señor García and José', target: 'Señor García i José' },
  ],
  cs: [
    { source: 'Order from Müller', target: 'Objednávka od pana Müllera' },
    { source: 'Office in Łódź', target: 'Kancelář v Łódź' },
    { source: 'Crème brûlée', target: 'Crème brûlée jako dezert' },
    { source: 'Meeting in Győr', target: 'Schůzka v Győr' },
  ],
  tr: [
    { source: 'Order from Müller', target: 'Müller’den sipariş' },
    { source: 'Café crème', target: 'Café crème siparişi' },
    { source: 'Concert by Dvořák', target: 'Dvořák konseri' },
    { source: 'Trip to Kraków', target: 'Kraków gezisi' },
  ],
  ro: [
    { source: 'Order from Müller', target: 'Comandă de la Müller' },
    { source: 'Café and croissant', target: 'Café și croissant' },
    { source: 'Office in Łódź', target: 'Birou în Łódź' },
    { source: 'Road to Târgu Mureș, via Şiria', target: 'Drum spre Târgu Mureș, prin Şiria' },
  ],
  ru: [
    { source: 'Order from Müller GmbH', target: 'Заказ от Müller GmbH' },
    { source: 'Café Crème on the menu', target: 'Café Crème в меню' },
    { source: 'Concert by Dvořák', target: 'Концерт Dvořák' },
    { source: 'Ёлка и ёж', target: 'Ёлка и ёж в лесу' },
  ],
  uk: [
    { source: 'Order from Müller', target: 'Замовлення від Müller' },
    { source: 'The apostrophe in meat', target: 'Слово «м’ясо» має апостроф, а ґанок — ґ.' },
    { source: 'Café in Kraków', target: 'Кав’ярня Café у Kraków' },
  ],
  el: [
    { source: 'Order from Müller', target: 'Παραγγελία από Müller' },
    { source: 'Café au lait', target: 'Ένας café au lait, παρακαλώ' },
    { source: 'Fine dialytics', target: 'Ϊ, ϊ, ΐ, ΰ και ϋ είναι σωστά.' },
  ],
}
