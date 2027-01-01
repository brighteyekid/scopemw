import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const globals = Object.fromEntries(
  ['console', 'process', 'fetch', 'setTimeout', 'URL'].map((name) => [name, 'readonly'])
);

export default tseslint.config(
  { ignores: ['**/dist/', '**/.next/', '**/out/', '**/next-env.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ['**/*.js', '**/*.mjs'], languageOptions: { globals } },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Tenant ids with control characters have to be matched in order to reject them.
      'no-control-regex': 'off',
    },
  },
  {
    files: ['tests/**', 'bench/**', 'examples/**'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  }
);
