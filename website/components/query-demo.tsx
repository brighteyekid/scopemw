'use client';

import { useEffect, useState } from 'react';
import { createPrismaScopeExtension } from '../../src/adapters/prisma';
import { withTenant } from '../../src/context';
import { matches, ROWS } from '@/lib/demo-db';

const TENANT = 'acme';

const QUERIES = [
  { name: 'Forgotten filter', operation: 'findMany', args: {} },
  {
    name: 'OR that widens the filter',
    operation: 'findMany',
    args: { where: { OR: [{ tenantId: 'acme' }, { amount: { gt: 0 } }] } },
  },
  {
    name: 'Forged tenant',
    operation: 'findMany',
    args: { where: { tenantId: 'globex' } },
  },
  {
    name: "Someone else's ID",
    operation: 'findUnique',
    args: { where: { id: 'inv_2' } },
  },
  {
    name: 'Row moved to another tenant',
    operation: 'updateMany',
    args: { where: { id: 'inv_1' }, data: { tenantId: { set: 'globex' } } },
  },
  { name: 'Delete everything', operation: 'deleteMany', args: {} },
];

type Args = Record<string, unknown>;
type Hook = (params: {
  model: string;
  operation: string;
  args: Args;
  query: (args: Args) => Promise<unknown>;
}) => Promise<unknown>;

const extension = createPrismaScopeExtension({ scopedModels: ['Invoice'] });
const guard = (extension.query as { $allModels: { $allOperations: Hook } }).$allModels
  .$allOperations;

interface Outcome {
  plain: string[];
  scoped: string[];
  /** The arguments that reach the database, or why the query was refused. */
  sent?: Args;
  error?: string;
}

const reached = (args: Args) => ROWS.filter((row) => matches(row, args.where)).map((row) => row.id);

async function run(operation: string, args: Args): Promise<Outcome> {
  const plain = reached(args);
  let sent: Args | undefined;
  try {
    await withTenant(TENANT, () =>
      guard({
        model: 'Invoice',
        operation,
        args,
        query: async (next) => {
          sent = next;
          return operation.startsWith('find') ? null : { count: 0 };
        },
      })
    );
  } catch (error) {
    return { plain, scoped: [], error: (error as Error).message };
  }
  return { plain, scoped: sent ? reached(sent) : [], sent };
}

const format = (value: unknown) => JSON.stringify(value, null, 2);

export function QueryDemo() {
  const [selected, setSelected] = useState(QUERIES[1]);
  const [source, setSource] = useState(() => format(QUERIES[1].args));
  const [outcome, setOutcome] = useState<Outcome>();
  const [problem, setProblem] = useState('');

  useEffect(() => {
    let current = true;
    let args: Args;
    try {
      args = JSON.parse(source || '{}');
    } catch {
      setProblem('This is not valid JSON yet.');
      return;
    }
    run(selected.operation, args).then(
      (next) => {
        if (!current) return;
        setOutcome(next);
        setProblem('');
      },
      (error: Error) => current && setProblem(error.message)
    );
    return () => {
      current = false;
    };
  }, [selected, source]);

  const leaked = outcome?.plain.filter(
    (id) => ROWS.find((row) => row.id === id)?.tenantId !== TENANT
  ).length;

  return (
    <section className="demo" aria-label="Try a query">
      <div className="demo-query">
        <div className="presets" role="group" aria-label="Example queries">
          {QUERIES.map((query) => (
            <button
              key={query.name}
              type="button"
              aria-pressed={query === selected}
              onClick={() => {
                setSelected(query);
                setSource(format(query.args));
              }}
            >
              {query.name}
            </button>
          ))}
        </div>
        <label htmlFor="query">
          <code>db.invoice.{selected.operation}()</code> arguments
        </label>
        <textarea
          id="query"
          value={source}
          onChange={(event) => setSource(event.target.value)}
          spellCheck={false}
          autoComplete="off"
          aria-describedby="query-problem"
        />
        <p id="query-problem" className="problem" aria-live="polite">
          {problem}
        </p>
      </div>

      <div className="demo-result">
        <table>
          <caption>Invoices this query reaches when Acme is signed in</caption>
          <thead>
            <tr>
              <th scope="col">Invoice</th>
              <th scope="col">Tenant</th>
              <th scope="col" className="amount">
                Amount
              </th>
              <th scope="col">Prisma</th>
              <th scope="col">With scopemw</th>
            </tr>
          </thead>
          <tbody>
            {ROWS.map((row) => {
              const own = row.tenantId === TENANT;
              const cell = (ids?: string[]) =>
                ids?.includes(row.id) ? (
                  <span className={own ? 'hit' : 'hit leak'}>{own ? 'Reached' : 'Leaked'}</span>
                ) : (
                  <span className="miss">No</span>
                );
              return (
                <tr key={row.id} className={own ? 'own' : 'foreign'}>
                  <th scope="row">{row.id}</th>
                  <td>{own ? 'Acme' : 'Globex'}</td>
                  <td className="amount">${row.amount.toLocaleString('en-US')}</td>
                  <td>{cell(outcome?.plain)}</td>
                  <td>{cell(outcome?.scoped)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="sent" aria-live="polite">
          <p>
            {!outcome
              ? 'Running the query'
              : outcome.error
                ? 'scopemw refused to run it:'
                : leaked
                  ? 'scopemw sent this to the database instead:'
                  : 'scopemw sent this to the database:'}
          </p>
          {/* Scrollable, so it must be reachable by keyboard. */}
          <pre tabIndex={0} aria-label="What scopemw did">
            {outcome && (outcome.error ?? format(outcome.sent))}
          </pre>
        </div>
      </div>
    </section>
  );
}
