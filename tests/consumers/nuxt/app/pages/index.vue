<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n, useRoute } from '#imports'

const counts = [0, 1, 2, 5, 22, 0.5, 1.5]
const locales = ['de', 'en', 'pl', 'en-GB']
const route = useRoute()
const { t, tm, rt, locale, setLocale, mergeLocaleMessage } = useI18n()
const hydrated = ref(false)
const accountLoaded = ref(false)
const queryCount = typeof route.query.count === 'string' ? Number(route.query.count) : 2
const count = ref(Number.isFinite(queryCount) ? queryCount : 2)
const requestedLocale = route.query.locale

if (requestedLocale === 'de' || requestedLocale === 'en' || requestedLocale === 'pl' || requestedLocale === 'en-GB') {
  await setLocale(requestedLocale)
}

const arrayLength = computed(() => {
  const resource: unknown = tm('profile.steps')
  return Array.isArray(resource) ? resource.length : 0
})

function changeCount(event: Event): void {
  if (!(event.target instanceof HTMLInputElement)) return
  const value = Number(event.target.value)
  if (Number.isFinite(value)) count.value = value
}

async function changeLocale(event: Event): Promise<void> {
  if (!(event.target instanceof HTMLSelectElement)) return
  const value = event.target.value
  if (value === 'de' || value === 'en' || value === 'pl' || value === 'en-GB') await setLocale(value)
}

async function loadAccount(): Promise<void> {
  const messages = await import('../../i18n/locales/en/account.json')
  mergeLocaleMessage('en', messages.default)
  accountLoaded.value = true
}

onMounted(() => { hydrated.value = true })
</script>

<template>
  <main>
    <h1 data-testid="message-brand">{{ t('brand.name') }}</h1>
    <label for="locale-select">Locale</label>
    <select id="locale-select" data-testid="locale-select" :value="locale" @change="changeLocale">
      <option v-for="value in locales" :key="value" :value="value">{{ value }}</option>
    </select>
    <label for="count-input">Count</label>
    <input id="count-input" data-testid="count-input" type="number" step="0.5" :value="count" @input="changeCount">
    <output data-testid="active-locale">{{ locale }}</output>
    <output data-testid="hydrated">{{ hydrated ? 'true' : 'false' }}</output>
    <p data-testid="message-greeting">{{ t('welcome.message', { name: 'Ada' }) }}</p>
    <p data-testid="message-literal">{{ t('symbols.message') }}</p>
    <p data-testid="message-workshop">{{ t('workshop.title') }}</p>
    <p data-testid="message-link">{{ t('links.workshop.message') }}</p>
    <p data-testid="message-quoted-link">{{ t('links.quoted.message') }}</p>
    <p data-testid="message-overlay">{{ t('overlay.message') }}</p>
    <p data-testid="message-region">{{ t('region.message') }}</p>
    <button data-testid="load-account" :disabled="locale !== 'en' || accountLoaded" @click="loadAccount">Load account</button>
    <output data-testid="account-loaded">{{ accountLoaded ? 'true' : 'false' }}</output>
    <p data-testid="message-fallback">{{ t('profile.form.name') }}</p>
    <p data-testid="message-plural">{{ t('sheets.message', { count }, count) }}</p>
    <p data-testid="message-amount">{{ t('amount.message', { amount: count }, count) }}</p>
    <p data-testid="message-gender">{{ t('members.message.female', { count }, count) }}</p>
    <i18n-t keypath="slot.message" tag="p" scope="global" data-testid="message-slot">
      <template #name><strong data-testid="slot-name">Ada</strong></template>
      <template #link><span data-testid="slot-link">{{ t('workshop.title') }}</span></template>
    </i18n-t>
    <i18n-t keypath="slotPlural.message" tag="p" scope="global" :plural="count" data-testid="message-slotplural">
      <template #name><strong data-testid="slotplural-name">Ada</strong></template>
    </i18n-t>
    <ol data-testid="message-array" :data-length="arrayLength">
      <li data-testid="array-step">{{ rt(tm('profile.steps.0')) }}</li>
      <li>
        <span data-testid="array-title">{{ rt(tm('profile.steps.1.title')) }}</span>
        <ul>
          <li data-testid="array-tip-first">{{ rt(tm('profile.steps.1.tips.0')) }}</li>
          <li data-testid="array-tip-second">{{ rt(tm('profile.steps.1.tips.1')) }}</li>
        </ul>
      </li>
    </ol>
    <p data-testid="numeric-key-zero">{{ t('profile.numericKeys.0') }}</p>
    <p data-testid="numeric-key-one">{{ t('profile.numericKeys.1') }}</p>
    <table data-testid="count-vectors">
      <tbody>
        <tr v-for="value in counts" :key="value" data-testid="count-row" :data-count="value">
          <th>{{ value }}</th>
          <td data-testid="count-sheets">{{ t('sheets.message', { count: value }, value) }}</td>
          <td data-testid="count-amount">{{ t('amount.message', { amount: value }, value) }}</td>
          <td data-testid="count-female">{{ t('members.message.female', { count: value }, value) }}</td>
          <td data-testid="count-slotplural">{{ t('slotPlural.message', { name: 'Ada', count: value }, value) }}</td>
        </tr>
      </tbody>
    </table>
  </main>
</template>
