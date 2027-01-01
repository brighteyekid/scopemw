import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getDocs, renderMarkdown } from '@/lib/docs';
import { site } from '@/lib/site';

export const dynamicParams = false;

export async function generateStaticParams() {
  return (await getDocs()).map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: PageProps<'/docs/[slug]'>): Promise<Metadata> {
  const { slug } = await params;
  const doc = (await getDocs()).find((item) => item.slug === slug);
  return {
    title: doc?.title,
    description: doc?.description,
    alternates: { canonical: `/docs/${slug}` },
  };
}

export default async function DocPage({ params }: PageProps<'/docs/[slug]'>) {
  const { slug } = await params;
  const docs = await getDocs();
  const index = docs.findIndex((item) => item.slug === slug);
  if (index === -1) notFound();

  const doc = docs[index];
  const next = docs[index + 1];

  return (
    <div className="docs">
      <nav className="docs-nav" aria-label="Documentation">
        {docs.map((item) => (
          <Link
            key={item.slug}
            href={`/docs/${item.slug}`}
            aria-current={item.slug === slug ? 'page' : undefined}
          >
            {item.title}
          </Link>
        ))}
      </nav>
      <main id="content">
        <article className="prose">
          <h1>{doc.title}</h1>
          <p className="lead">{doc.description}</p>
          <div dangerouslySetInnerHTML={{ __html: await renderMarkdown(doc.body) }} />
        </article>
        <div className="docs-end">
          <a href={`${site.repo}/edit/main/docs/${doc.file}`}>Edit this page on GitHub</a>
          {next && <Link href={`/docs/${next.slug}`}>Next: {next.title}</Link>}
        </div>
      </main>
    </div>
  );
}
