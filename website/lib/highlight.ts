import { codeToHtml } from 'shiki';

/** Renders code as HTML with both themes, chosen by CSS. */
export function highlight(code: string, lang: string): Promise<string> {
  return codeToHtml(code, {
    lang,
    themes: { light: 'github-light-default', dark: 'github-dark-default' },
    defaultColor: 'light-dark()',
  });
}
