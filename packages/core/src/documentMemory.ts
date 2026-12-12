/** User-approved terminology, shared by translation and the reader. */
export interface GlossaryEntry {
  id: string;
  source: string;
  target: string;
}

/** Cross-document global/domain glossary record stored in the local Managed Library. */
export interface GlobalGlossaryEntry extends GlossaryEntry {
  /** Optional domain/collection tag (e.g. "AI", "STM32", "Finance", "" = universal). */
  domain?: string;
  /** Optional source language code ("auto" = any). */
  sourceLang?: string;
  /** Optional target language code ("" or "any" = applies to all target languages). */
  targetLang?: string;
  /** Optional human note or usage context. */
  note?: string;
  updatedAt?: string;
}
