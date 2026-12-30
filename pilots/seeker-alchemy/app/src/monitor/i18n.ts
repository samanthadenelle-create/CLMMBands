import * as en from './locales/en.json';
import * as es from './locales/es.json'; // AI draft pending Spanish terminology review.

type Locale = 'en' | 'es';
export type Key = keyof typeof en;
type Catalog = Partial<Record<Key, string>>;
type Values = Record<string, string | number>;
const resources: Record<Locale, Catalog> = { en, es };

export function resolveLocale(input?: string | null): Locale {
  if (typeof input !== 'string') return 'en';
  const tag = input.trim().replace(/_/g, '-');
  // Some mobile runtimes support DateTimeFormat without getCanonicalLocales.
  if (typeof Intl === 'undefined' || !Intl.getCanonicalLocales) {
    return /^es(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?$/i.test(tag) ? 'es' : 'en';
  }
  try {
    return Intl.getCanonicalLocales(tag)[0].split('-')[0] === 'es' ? 'es' : 'en';
  } catch {
    return 'en';
  }
}

export function runtimeLocale(): Locale {
  try {
    return resolveLocale(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return 'en';
  }
}

function lookup(catalog: Catalog, key: Key) {
  if (!Object.prototype.hasOwnProperty.call(catalog, key)) return undefined;
  const value = catalog[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function createTranslator(locale?: string | null, catalog = resources[resolveLocale(locale)]) {
  return (key: Key, values: Values = {}): string => {
    const template = lookup(catalog, key) ?? lookup(en, key);
    if (template === undefined) return key;
    return template.replace(/\{(\w+)\}/g, (token, name) =>
      Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : token);
  };
}
