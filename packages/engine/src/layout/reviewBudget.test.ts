import { expect, it } from 'vitest';
import { reviewLimits, contextPageLimit } from './reviewBudget';

it('exposes a runner cap below the UI minimum and never raises a smaller profile cap', () => {
  expect(reviewLimits(undefined, 4).reviewMaxTurns).toBe(4);
  expect(reviewLimits({ reviewMaxTurns: 10 }, 20).reviewMaxTurns).toBe(10);
  expect(reviewLimits().reviewMaxTurns).toBe(100);
  expect(() => reviewLimits(undefined, 0)).toThrow('正整数');
});

it('reserves room for output and candidate images instead of carrying a 1M provider batch into a smaller context', () => {
  expect(contextPageLimit(272000, 128000)).toBe(1);
  expect(contextPageLimit(1048576, 393216)).toBe(9);
  expect(contextPageLimit(32000, 128000)).toBe(1); // The driver still rejects an individually oversized request.
});
