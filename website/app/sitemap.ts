import type { MetadataRoute } from 'next';
import { getDocs } from '@/lib/docs';
import { site } from '@/lib/site';

export const dynamic = 'force-static';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const docs = await getDocs();
  return [{ url: site.url }, ...docs.map(({ slug }) => ({ url: `${site.url}/docs/${slug}` }))];
}
