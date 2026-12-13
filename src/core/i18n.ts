import type { IdNamespace } from '../types/id';
import { en } from './locales/en';
import { pl } from './locales/pl';

type Message = string | Partial<Record<Intl.LDMLPluralRule, string>>;
export type MessageKey = keyof typeof en;
export type Messages = Record<MessageKey, Message>;

const dictionaries: Record<string, Messages> = { en, pl };
let language = 'en';

export function setLanguage(code: string | null | undefined): void {
  const base = code?.toLowerCase().split(/[-_]/)[0];
  language = base && base in dictionaries ? base : 'en';
}

/** Follows the language the user picked in iD, falling back to English. */
export function initLocale(iD: IdNamespace): void {
  setLanguage(iD.localizer?.languageCode() ?? document.documentElement.lang);
}

/** Plural messages pick their form from `vars.count`. */
export function t(key: MessageKey, vars: Record<string, string | number> = {}): string {
  const message = dictionaries[language]![key];
  let text: string;
  if (typeof message === 'string') {
    text = message;
  } else {
    const form = new Intl.PluralRules(language).select(Number(vars.count ?? 0));
    text = message[form] ?? message.other ?? '';
  }
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  );
}
