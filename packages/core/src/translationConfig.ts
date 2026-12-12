/**
 * Shared multi-language translation configuration and presets.
 *
 * Used across settings UI, Electron/web bridges, DocumentHarness, and prompt
 * generation so source/target language and style stay deterministic and part of
 * the translation revision cache key.
 */

export interface LanguageOption {
  code: string;
  label: string;
  promptName: string;
}

export const SUPPORTED_SOURCE_LANGUAGES: readonly LanguageOption[] = [
  { code: 'auto', label: '自动检测', promptName: 'the source language (auto-detected)' },
  { code: 'en', label: 'English (英文)', promptName: 'English' },
  { code: 'zh-CN', label: '简体中文', promptName: 'Simplified Chinese' },
  { code: 'zh-TW', label: '繁體中文', promptName: 'Traditional Chinese' },
  { code: 'ja', label: '日本語 (日文)', promptName: 'Japanese' },
  { code: 'ko', label: '한국어 (韩文)', promptName: 'Korean' },
  { code: 'de', label: 'Deutsch (德文)', promptName: 'German' },
  { code: 'fr', label: 'Français (法文)', promptName: 'French' },
  { code: 'es', label: 'Español (西班牙文)', promptName: 'Spanish' },
  { code: 'ru', label: 'Русский (俄文)', promptName: 'Russian' },
] as const;

export const SUPPORTED_TARGET_LANGUAGES: readonly LanguageOption[] = [
  { code: 'zh-CN', label: '简体中文', promptName: 'Simplified Chinese (zh-CN)' },
  { code: 'zh-TW', label: '繁體中文', promptName: 'Traditional Chinese (zh-TW)' },
  { code: 'en', label: 'English (英文)', promptName: 'English (en)' },
  { code: 'ja', label: '日本語 (日文)', promptName: 'Japanese (ja)' },
  { code: 'ko', label: '한국어 (韩文)', promptName: 'Korean (ko)' },
  { code: 'de', label: 'Deutsch (德文)', promptName: 'German (de)' },
  { code: 'fr', label: 'Français (法文)', promptName: 'French (fr)' },
  { code: 'es', label: 'Español (西班牙文)', promptName: 'Spanish (es)' },
] as const;

export type TranslationStylePreset = 'academic' | 'technical' | 'concise' | 'literal';

export const TRANSLATION_STYLE_PRESETS: ReadonlyArray<{
  id: TranslationStylePreset;
  label: string;
  description: string;
  promptInstruction: string;
}> = [
  {
    id: 'academic',
    label: '学术论文',
    description: '严谨流畅的学术表达，保留专业术语与限定语气',
    promptInstruction: 'in the register of formal academic writing',
  },
  {
    id: 'technical',
    label: '技术手册 / 规范',
    description: '精准直白，保留寄存器名、位域、协议术语与工程惯例',
    promptInstruction: 'in precise engineering and technical documentation style, preserving register names, bitfields, protocol terms, and exact specifications',
  },
  {
    id: 'concise',
    label: '精炼易读',
    description: '拆分长难句，自然流畅、便于快速精读',
    promptInstruction: 'clearly and concisely, breaking overly dense clauses into natural readable sentences without losing any factual detail',
  },
  {
    id: 'literal',
    label: '逐句忠实直译',
    description: '紧贴原文结构，尽量一一对应，方便对照逐词校对',
    promptInstruction: 'closely following the original sentence structure for faithful side-by-side comparison while remaining grammatical',
  },
] as const;

export interface TranslationConfig {
  sourceLang: string;
  targetLang: string;
  style: TranslationStylePreset;
  customInstructions: string;
}

export const DEFAULT_TRANSLATION_CONFIG: TranslationConfig = {
  sourceLang: 'auto',
  targetLang: 'zh-CN',
  style: 'academic',
  customInstructions: '',
};

const VALID_SOURCE_CODES = new Set(SUPPORTED_SOURCE_LANGUAGES.map((l) => l.code));
const VALID_TARGET_CODES = new Set(SUPPORTED_TARGET_LANGUAGES.map((l) => l.code));
const VALID_STYLES = new Set<TranslationStylePreset>(['academic', 'technical', 'concise', 'literal']);

export const MAX_CUSTOM_TRANSLATION_INSTRUCTIONS = 800;

export function normalizeTranslationConfig(input?: Partial<TranslationConfig> | null): TranslationConfig {
  const sourceLang =
    typeof input?.sourceLang === 'string' && VALID_SOURCE_CODES.has(input.sourceLang)
      ? input.sourceLang
      : DEFAULT_TRANSLATION_CONFIG.sourceLang;
  const targetLang =
    typeof input?.targetLang === 'string' && VALID_TARGET_CODES.has(input.targetLang)
      ? input.targetLang
      : DEFAULT_TRANSLATION_CONFIG.targetLang;
  const style =
    typeof input?.style === 'string' && VALID_STYLES.has(input.style as TranslationStylePreset)
      ? (input.style as TranslationStylePreset)
      : DEFAULT_TRANSLATION_CONFIG.style;
  const customInstructions =
    typeof input?.customInstructions === 'string'
      ? input.customInstructions.trim().slice(0, MAX_CUSTOM_TRANSLATION_INSTRUCTIONS)
      : '';
  return { sourceLang, targetLang, style, customInstructions };
}

export function getSourceLanguageOption(code: string): LanguageOption {
  return SUPPORTED_SOURCE_LANGUAGES.find((l) => l.code === code) ?? SUPPORTED_SOURCE_LANGUAGES[0]!;
}

export function getTargetLanguageOption(code: string): LanguageOption {
  return SUPPORTED_TARGET_LANGUAGES.find((l) => l.code === code) ?? SUPPORTED_TARGET_LANGUAGES[0]!;
}

export function getStylePresetOption(style: TranslationStylePreset) {
  return TRANSLATION_STYLE_PRESETS.find((s) => s.id === style) ?? TRANSLATION_STYLE_PRESETS[0]!;
}
