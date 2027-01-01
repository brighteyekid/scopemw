export interface Row {
  id: string;
  tenantId: string;
  customer: string;
  amount: number;
}

export const ROWS: readonly Row[] = [
  { id: 'inv_1', tenantId: 'acme', customer: 'Northwind', amount: 1200 },
  { id: 'inv_2', tenantId: 'globex', customer: 'Initech', amount: 9800 },
  { id: 'inv_3', tenantId: 'acme', customer: 'Hooli', amount: 450 },
  { id: 'inv_4', tenantId: 'globex', customer: 'Umbrella', amount: 7300 },
  { id: 'inv_5', tenantId: 'globex', customer: 'Soylent', amount: 2150 },
];

const COMPARE: Record<string, (value: never, operand: never) => boolean> = {
  equals: (value, operand) => value === operand,
  not: (value, operand) => value !== operand,
  in: (value, operand: never[]) => operand.includes(value),
  notIn: (value, operand: never[]) => !operand.includes(value),
  gt: (value, operand) => value > operand,
  gte: (value, operand) => value >= operand,
  lt: (value, operand) => value < operand,
  lte: (value, operand) => value <= operand,
  contains: (value: string, operand: string) => value.includes(operand),
};

/** Evaluates the part of Prisma's `where` syntax that makes sense for one small table. */
export function matches(row: Row, where: unknown): boolean {
  const list = (value: unknown) => (Array.isArray(value) ? value : [value]);
  return Object.entries((where ?? {}) as Record<string, unknown>).every(([key, value]) => {
    if (key === 'AND') return list(value).every((part) => matches(row, part));
    if (key === 'OR') return list(value).some((part) => matches(row, part));
    if (key === 'NOT') return !list(value).some((part) => matches(row, part));
    if (!(key in row)) throw new Error(`Invoice has no field "${key}".`);
    const cell = row[key as keyof Row];
    if (value === null || typeof value !== 'object') return cell === value;
    return Object.entries(value).every(([operator, operand]) => {
      const compare = COMPARE[operator];
      if (!compare) throw new Error(`The demo does not support "${operator}".`);
      return compare(cell as never, operand as never);
    });
  });
}
