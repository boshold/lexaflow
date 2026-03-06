import type { TranslateBatchResult, AdapterStatus } from '../../src/types/adapter.js'

export const mockBatchResult: TranslateBatchResult = {
  translations: [
    { key: 'nav.home', translatedValue: 'Startseite' },
    { key: 'nav.about', translatedValue: 'Über uns' },
    { key: 'dashboard.title', translatedValue: 'Übersicht' },
  ],
  billedCharacters: 42,
}

export const mockBatchResultWithErrors: TranslateBatchResult = {
  translations: [
    { key: 'nav.home', translatedValue: 'Startseite' },
  ],
  billedCharacters: 12,
  errors: [
    { key: 'nav.about', error: 'Translation failed: quota exceeded' },
  ],
}

export const mockAdapterStatusAvailable: AdapterStatus = {
  available: true,
  characterCount: 50000,
  characterLimit: 500000,
}

export const mockAdapterStatusUnavailable: AdapterStatus = {
  available: false,
}
