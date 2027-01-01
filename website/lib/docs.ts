import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Marked } from 'marked';
import { highlight } from './highlight';

const DOCS_DIR = path.join(process.cwd(), '../docs');

export interface Doc {
  slug: string;
  file: string;
  title: string;
  description: string;
  body: string;
}

/** Reads docs/NN-slug.md in order. Each file starts with `title` and `description` front matter. */
export async function getDocs(): Promise<Doc[]> {
  const files = (await readdir(DOCS_DIR)).filter((file) => file.endsWith('.md')).sort();

  return Promise.all(
    files.map(async (file) => {
      const source = await readFile(path.join(DOCS_DIR, file), 'utf8');
      const match = /^---\ntitle: (.+)\ndescription: (.+)\n---\n([\s\S]+)$/.exec(source);
      if (!match) throw new Error(`docs/${file} needs title and description front matter`);
      const [, title, description, body] = match;
      return { slug: file.replace(/^\d+-|\.md$/g, ''), file, title, description, body };
    })
  );
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

export async function renderMarkdown(markdown: string): Promise<string> {
  const marked = new Marked({
    async: true,
    async walkTokens(token) {
      if (token.type === 'code') {
        token.text = await highlight(token.text, token.lang || 'text');
      } else if (token.type === 'link') {
        // Relative links work on GitHub; point them at the website's pages here.
        token.href = token.href.replace(/^\.\/\d+-([\w-]+)\.md/, '/docs/$1');
      }
    },
    renderer: {
      code: ({ text }) => text,
      heading({ tokens, depth, text }) {
        const id = slugify(text);
        const content = this.parser.parseInline(tokens);
        return `<h${depth} id="${id}"><a href="#${id}">${content}</a></h${depth}>`;
      },
    },
  });
  const html = await marked.parse(markdown);
  return html
    .replaceAll('<table>', '<div class="table" tabindex="0"><table>')
    .replaceAll('</table>', '</table></div>');
}
