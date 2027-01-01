import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <main id="content" className="not-found">
      <h1>Page not found</h1>
      <p>
        The address may be wrong, or the page has moved. Go to the <Link href="/">home page</Link>{' '}
        or the <Link href="/docs/getting-started">documentation</Link>.
      </p>
    </main>
  );
}
