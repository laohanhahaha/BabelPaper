/** Planning allowance per bounded page preview, used when usage is missing.
 * Provider-reported tokens always take precedence; this is not a billing figure. */
export const IMAGE_INPUT_ALLOWANCE_TOKENS = 8192;

/** Rough token counts for request limits and missing provider usage. */
export function estimateInputTokens(chars: number): number {
  return Math.ceil(chars / 3.5);
}

/** Chinese output for English input: about 0.55 characters per source character, ~1.4 characters per token. */
export function estimateOutputTokens(sourceChars: number, sentences: number): number {
  return Math.ceil((sourceChars * 0.55) / 1.4) + 24 * sentences;
}
