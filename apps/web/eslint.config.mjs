import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTypeScript from 'eslint-config-next/typescript';
import { testDatabaseEnvRule } from '../../tooling/eslint-test-database-env.mjs';
import { rejectVerifiedNudgeDeliveryAssertion } from '../../tooling/verified-nudge-delivery-lint.mjs';

const fenCast = {
  selector: "TSAsExpression > TSTypeReference.typeAnnotation[typeName.name='Fen']",
  message:
    'Make a Fen with parseFen or requireFen from board-model.ts, so a board the client cannot draw takes the invalid path.',
};
const boardStateHooks =
  'The board keeps its client state in one machine: add a field and an event in board-machine.ts, which board-store.ts runs. A second copy here goes stale when a late answer lands.';

const restrictedSyntax = [
  ...testDatabaseEnvRule.slice(1),
  ...rejectVerifiedNudgeDeliveryAssertion.slice(1),
];

export default defineConfig([
  ...nextVitals,
  ...nextTypeScript,
  {
    files: ['**/*.{js,mjs,cjs,jsx,ts,tsx}'],
    rules: {
      'react/no-danger': 'error',
      'no-restricted-syntax': ['error', ...restrictedSyntax, fenCast],
    },
  },
  {
    files: ['**/board-model.ts'],
    rules: { 'no-restricted-syntax': ['error', ...restrictedSyntax] },
  },
  {
    files: ['**/games/*/move-entry.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'react',
              importNames: ['useState', 'useRef', 'useReducer'],
              message: boardStateHooks,
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...restrictedSyntax,
        fenCast,
        {
          selector:
            "MemberExpression[object.name='React'][property.name=/^(useState|useRef|useReducer)$/]",
          message: boardStateHooks,
        },
      ],
    },
  },
  {
    files: ['e2e/**/*.ts'],
    ignores: ['e2e/environment.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...restrictedSyntax,
        fenCast,
        {
          selector:
            'Literal[value=/127[.]0[.]0[.]1:[0-9]/], TemplateElement[value.cooked=/127[.]0[.]0[.]1:[0-9]/]',
          message: 'Use Playwright baseURL for the web server address or the E2E origin fixture.',
        },
      ],
    },
  },
  {
    // Next.js serialises a not-found page into the payload of every route under it, and
    // React preloads each server-rendered <img> that is not lazy, and each image marked
    // priority or preload. Any of them costs every page a high-priority request (fab208b).
    // An image in a component the page imports is not seen here; e2e/page-loading.spec.ts
    // checks the result in a browser.
    files: ['src/app/**/{not-found,global-not-found}.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...restrictedSyntax,
        fenCast,
        {
          selector:
            "JSXOpeningElement[name.name='img']:not(:has(JSXAttribute[name.name='loading']))",
          message:
            'An <img> in a not-found page must have loading="lazy". Next.js puts this page in every route\'s payload, and React preloads a non-lazy <img>, so every page would fetch it at high priority.',
        },
        {
          selector:
            "JSXAttribute[name.name='loading']:not([value.value='lazy']):not([value.expression.value='lazy'])",
          message:
            'An image in a not-found page must use loading="lazy". Next.js puts this page in every route\'s payload, so a non-lazy image is fetched on every page.',
        },
        {
          selector: 'JSXAttribute[name.name=/^(priority|preload|fetchPriority)$/]',
          message:
            "Remove this attribute. Next.js puts a not-found page in every route's payload, so a priority or preloaded image here is fetched on every page.",
        },
      ],
    },
  },
  globalIgnores(['.next/**', 'coverage/**', 'node_modules/**', 'next-env.d.ts']),
]);
