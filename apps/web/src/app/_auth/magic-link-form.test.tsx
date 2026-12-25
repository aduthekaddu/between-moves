// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { MagicLinkForm } from './magic-link-form';

it('limits the sign-up name to 60 characters', () => {
  const form = document.createElement('div');
  form.innerHTML = renderToStaticMarkup(<MagicLinkForm mode="sign-up" />);
  expect(form.querySelector<HTMLInputElement>('input[name="name"]')?.maxLength).toBe(60);
});
