import type { Metadata } from 'next';
import Link from 'next/link';
import { CopyButton } from '@/components/copy-button';
import { QueryDemo } from '@/components/query-demo';
import { highlight } from '@/lib/highlight';
import { site } from '@/lib/site';

export const metadata: Metadata = { alternates: { canonical: '/' } };

const INSTALL = 'npm install scopemw';

const SETUP = `// Once, where you create the client
export const db = scopePrisma(new PrismaClient(), {
  scopedModels: ['Invoice', 'Customer'],
});

// Once, after your own authentication
app.use(expressScopeMiddleware({
  resolveTenant: (req) => req.auth?.orgId,
}));

// Everywhere else, queries stay as they are
app.get('/invoices/:id', async (req, res) => {
  const invoice = await db.invoice.findUnique({
    where: { id: req.params.id },
  });
  invoice ? res.json(invoice) : res.sendStatus(404);
});`;

export default async function HomePage() {
  const setup = await highlight(SETUP, 'ts');

  return (
    <main id="content" className="home">
      <div className="hero">
        <h1>Every query stays inside its tenant.</h1>
        <div>
          <p>
            One forgotten filter can show a customer someone else’s data. scopemw wraps Prisma and
            Drizzle, and filters, checks or refuses every query before it runs.
          </p>
          <div className="actions">
            <Link className="button" href="/docs/getting-started">
              Get started
            </Link>
            <div className="install">
              <code>{INSTALL}</code>
              <CopyButton text={INSTALL} />
            </div>
          </div>
        </div>
      </div>

      <QueryDemo />
      <p className="demo-note">
        This runs the real Prisma guard in your browser on a made-up table. Edit the arguments and
        try to reach a Globex row.
      </p>

      <section className="split">
        <div>
          <h2>Set the tenant once</h2>
          <p>
            Read it from a verified session and scopemw carries it through the request, including
            timers, transactions and background jobs.
          </p>
          <p>If no tenant is set, the query throws. It never falls back to returning everything.</p>
          <Link href="/docs/getting-started">Read the quickstart</Link>
        </div>
        <div className="code" dangerouslySetInnerHTML={{ __html: setup }} />
      </section>

      <section className="facts">
        <h2>It covers the queries a simple filter misses</h2>
        <dl>
          <div>
            <dt>Relations and nested writes</dt>
            <dd>
              Includes, counts, cursors, upserts and foreign keys are checked at every depth.{' '}
              <Link href="/docs/prisma">How Prisma is guarded</Link>
            </dd>
          </div>
          <div>
            <dt>Joins, CTEs and raw fragments</dt>
            <dd>
              Each part of a Drizzle query is scoped, and raw SQL that cannot be is refused.{' '}
              <Link href="/docs/drizzle">How Drizzle is guarded</Link>
            </dd>
          </div>
          <div>
            <dt>Twelve attacks, twelve blocked</dt>
            <dd>
              On a real database, plain Prisma stops none and the usual <code>$extends</code>{' '}
              snippet stops six. <Link href="/docs/security">See the attacks</Link>
            </dd>
          </div>
          <div>
            <dt>Small enough to leave on</dt>
            <dd>
              About 5 µs for each query and no runtime dependencies.{' '}
              <Link href="/docs/performance">See the measurements</Link>
            </dd>
          </div>
        </dl>
      </section>

      <section className="fit">
        <h2>Add it to an app that is already live</h2>
        <p>
          Start in shadow mode, which changes nothing and reports what it would have stopped. Then
          enforce deletes, one model, and finally everything.{' '}
          <Link href="/docs/rollout">Plan a rollout</Link>
        </p>
        <p>
          On PostgreSQL, add <Link href="/docs/postgres-rls">row-level security</Link> as a second
          layer that holds even when application code is wrong.
        </p>
        <p>
          Found a way around it? Please{' '}
          <a href={`${site.repo}/security/advisories/new`}>report it privately</a>.
        </p>
      </section>
    </main>
  );
}
