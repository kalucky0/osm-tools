import { afterEach, describe, expect, test } from 'bun:test';
import { setLanguage, t, type MessageKey } from './i18n';
import { en } from './locales/en';
import { pl } from './locales/pl';

function placeholders(message: unknown): string[] {
  const texts = typeof message === 'string' ? [message] : Object.values(message as object);
  const names = new Set<string>();
  for (const text of texts) {
    for (const match of String(text).matchAll(/\{(\w+)\}/g)) names.add(match[1]!);
  }
  return [...names].sort();
}

afterEach(() => setLanguage('en'));

describe('locales', () => {
  test('Polish messages use the same placeholders as English', () => {
    for (const key of Object.keys(en) as MessageKey[]) {
      expect({ key, names: placeholders(pl[key]) }).toEqual({ key, names: placeholders(en[key]) });
    }
  });

  test('Polish plural messages have every Polish plural form', () => {
    for (const key of Object.keys(en) as MessageKey[]) {
      const message = pl[key];
      if (typeof message === 'string') continue;
      expect({ key, forms: Object.keys(message).sort() }).toEqual({
        key,
        forms: ['few', 'many', 'one', 'other'],
      });
    }
  });
});

describe('t', () => {
  test('fills placeholders', () => {
    expect(t('common.target', { name: 'Lidl' })).toBe('Target: Lidl ×');
  });

  test('picks English plural forms', () => {
    expect(t('common.areas', { count: 1 })).toBe('1 area');
    expect(t('common.areas', { count: 2 })).toBe('2 areas');
  });

  test('picks Polish plural forms', () => {
    setLanguage('pl');
    expect(t('common.areas', { count: 1 })).toBe('1 obszar');
    expect(t('common.areas', { count: 2 })).toBe('2 obszary');
    expect(t('common.areas', { count: 5 })).toBe('5 obszarów');
    expect(t('common.areas', { count: 22 })).toBe('22 obszary');
  });

  test('matches region codes to their base language', () => {
    setLanguage('pl-PL');
    expect(t('fill.label')).toBe('Wypełnij');
  });

  test('falls back to English for unknown languages', () => {
    setLanguage('de');
    expect(t('fill.label')).toBe('Fill');
    setLanguage(undefined);
    expect(t('fill.label')).toBe('Fill');
  });
});
