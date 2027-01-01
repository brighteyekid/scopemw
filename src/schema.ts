import type { RelationKind, ResolvedRelationTarget } from './types.js';

interface DataModelField {
  readonly name: string;
  readonly kind: string;
  readonly type: string;
  readonly isList?: boolean;
  readonly relationName?: string | null;
  readonly relationFromFields?: readonly string[];
  readonly relationToFields?: readonly string[];
}

export interface SchemaRelation extends Omit<ResolvedRelationTarget, 'kind'> {
  /** Undefined when neither the client nor its schema text reveals it. */
  readonly kind?: RelationKind;
  readonly relationName?: string;
  /** Scalar FK columns on this side; undefined when unknown. */
  readonly fromFields?: readonly string[];
  readonly toFields?: readonly string[];
}

/** Model metadata read from the generated Prisma client, so guards never have to guess what a key is. */
export interface SchemaInfo {
  /** `null` = known scalar, `undefined` = unknown model or field. */
  relation(model: string | undefined, field: string): SchemaRelation | null | undefined;
  hasField(model: string, field: string): boolean | undefined;
  relations(model: string | undefined): ReadonlyMap<string, SchemaRelation> | undefined;
}

type RelationShape = Required<Pick<SchemaRelation, 'kind' | 'fromFields' | 'toFields'>>;

/** Prisma 7 drops arity and foreign keys from its runtime model but still ships the schema text. */
function parseInlineSchema(text: unknown): Map<string, RelationShape> {
  const shapes = new Map<string, RelationShape>();
  if (typeof text !== 'string') return shapes;
  // Drop comments, keeping string literals such as "https://..." intact.
  const source = text.replace(/"(?:\\.|[^"\\])*"|\/\/.*/g, (m) => (m[0] === '"' ? m : ''));
  for (const [, model, body] of source.matchAll(/^\s*model\s+(\w+)\s*\{([^}]*)\}/gm)) {
    for (const [, field, list, rest] of body!.matchAll(/^[ \t]*(\w+)[ \t]+\w+(\[\])?\??(.*)$/gm)) {
      const columns = (key: string): string[] =>
        new RegExp(`@relation\\(.*\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(rest!)?.[1]?.match(/\w+/g) ??
        [];
      shapes.set(`${model}.${field}`, {
        kind: list ? 'many' : 'one',
        fromFields: columns('fields'),
        toFields: columns('references'),
      });
    }
  }
  return shapes;
}

export function readPrismaSchema(client: unknown): SchemaInfo | undefined {
  const internals = client as
    | { _runtimeDataModel?: { models?: unknown }; _engineConfig?: { inlineSchema?: unknown } }
    | undefined;
  const raw = internals?._runtimeDataModel?.models;
  if (!raw || typeof raw !== 'object') return undefined;
  let shapes: Map<string, RelationShape> | undefined;

  const models = new Map<string, { fields: Set<string>; relations: Map<string, SchemaRelation> }>();
  for (const [name, def] of Object.entries(
    raw as Record<string, { fields: readonly DataModelField[] }>
  )) {
    const relations = new Map<string, SchemaRelation>();
    for (const f of def.fields) {
      // Composite types are also kind "object" but never leave the row.
      if (f.kind !== 'object' || !(f.type in raw)) continue;
      relations.set(f.name, {
        model: f.type.toLowerCase(),
        ...(f.relationName ? { relationName: f.relationName } : {}),
        ...(f.isList === undefined
          ? (shapes ??= parseInlineSchema(internals?._engineConfig?.inlineSchema)).get(
              `${name}.${f.name}`
            )
          : {
              kind: f.isList ? ('many' as const) : ('one' as const),
              fromFields: f.relationFromFields ?? [],
              toFields: f.relationToFields ?? [],
            }),
      });
    }
    models.set(name.toLowerCase(), { fields: new Set(def.fields.map((f) => f.name)), relations });
  }

  const find = (model: string | undefined) => (model ? models.get(model.toLowerCase()) : undefined);
  return {
    relation(model, field) {
      const m = find(model);
      if (!m || !m.fields.has(field)) return undefined;
      return m.relations.get(field) ?? null;
    },
    hasField: (model, field) => find(model)?.fields.has(field),
    relations: (model) => find(model)?.relations,
  };
}
