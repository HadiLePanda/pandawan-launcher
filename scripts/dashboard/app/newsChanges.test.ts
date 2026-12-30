import { expect, it } from 'vitest';
import { newsChanges } from './src/lib/newsChanges';

it('sends a staged file alone when replacing existing artwork', () => {
  const fields = [{ flag: 'image-url' }];
  const original = { 'image-url': 'old.png' };
  expect(newsChanges(fields, { ...original, imageFile: 'new.png' }, original)).toEqual({
    imageFile: 'new.png',
  });
  expect(newsChanges(fields, original, original)).toEqual({});
  expect(newsChanges(fields, { 'image-url': '' }, original)).toEqual({ 'image-url': '' });
});
