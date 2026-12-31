import { expect, it } from 'vitest';
import { path } from './api';

it("sends a subgroup's slashes in a form no proxy rewrites", () => {
  expect([path('acme/shop'), path('acme/platform/shop')]).toEqual(['acme/shop', 'acme/platform~shop']);
});
