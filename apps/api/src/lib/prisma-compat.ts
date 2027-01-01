/**
 * Compatibility client over the Prisma ORM 8 Postgres client.
 *
 * The app's queries were written against the Prisma ORM 6/7 delegate API
 * (`prisma.user.findMany({ where, orderBy, include })`). Prisma ORM 8 replaced
 * that surface with the fluent collection API (`db.orm.public.User.where(…).all()`)
 * and has no compatibility mode, so this module translates the legacy calls
 * onto the new client at the single seam every query already goes through
 * (`src/lib/prisma.ts`), keeping the app's behavior without rewriting the
 * call sites.
 *
 * The translation is driven by the emitted contract (`src/prisma/contract.json`),
 * which carries each model's fields (scalar codecs) and relations (cardinality,
 * target model), so filters, includes and selects map faithfully.
 */
import { Pool } from 'pg';
import postgresDefault, { BigNumber, isPgPool } from '@prisma/orm-postgres/runtime';
const createPostgresClientDefault = postgresDefault as unknown as (o: unknown) => any;
import { contractFromJson } from '@prisma/orm-postgres/static';
import { and, or, not, all } from '@prisma/orm-postgres/orm-client';
import type { Contract } from '../prisma/contract';
import contractJson from '../prisma/contract.json';

/* ── Contract metadata ──────────────────────────────────────────────────── */

export const contract = contractFromJson<Contract>(contractJson as never);

interface FieldMeta {
  type?: { codecId?: string; kind?: string };
  nullable?: boolean;
}
interface RelationMeta {
  cardinality: string;
  to: { model: string; namespace: string };
}
interface ModelMeta {
  fields: Record<string, FieldMeta>;
  relations: Record<string, RelationMeta>;
}

const MODELS: Record<string, ModelMeta> = (
  contractJson as never as {
    domain: { namespaces: { public: { models: Record<string, ModelMeta> } } };
  }
).domain.namespaces.public.models;

function resolveModel(name: string): string | null {
  if (MODELS[name]) return name;
  const pascal = name.charAt(0).toUpperCase() + name.slice(1);
  return MODELS[pascal] ? pascal : null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof BigNumber);

const OP_KEYS = new Set([
  'gte', 'gt', 'lte', 'lt', 'eq', 'neq', 'not', 'in', 'notIn',
  'contains', 'startsWith', 'endsWith', 'mode', 'isNull',
]);
const RELATION_KEYS = new Set(['is', 'isNot', 'some', 'every', 'none']);

/** A legacy-record-not-found error, shaped like Prisma ORM 6/7's P2025. */
export class RecordNotFoundError extends Error {
  readonly code = 'P2025';
  constructor(model: string) {
    super(`No ${model} record was found`);
    this.name = 'PrismaClientKnownRequestError';
  }
}

/* ── Where translation ──────────────────────────────────────────────────── */

type FieldGetter = (name: string) => any;

function isOperatorObject(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((k) => OP_KEYS.has(k));
}

function isRelationObject(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((k) => RELATION_KEYS.has(k));
}

function applyOperator(f: any, op: string, v: unknown, mode: unknown): any {
  switch (op) {
    case 'gte': return f.gte(v);
    case 'gt': return f.gt(v);
    case 'lte': return f.lte(v);
    case 'lt': return f.lt(v);
    case 'eq': return f.eq(v);
    case 'neq': return v === null ? f.isNotNull() : f.neq(v);
    case 'not':
      if (v === null) return f.isNotNull();
      if (isPlainObject(v) && isOperatorObject(v)) return not(applyOperator(f, 'eq', v, mode));
      return f.neq(v);
    case 'in': return f.in(v as unknown[]);
    case 'notIn': return f.notIn(v as unknown[]);
    case 'contains':
      return mode === 'insensitive' ? f.ilike(`%${v}%`) : f.like(`%${v}%`);
    case 'startsWith':
      return mode === 'insensitive' ? f.ilike(`${v}%`) : f.like(`${v}%`);
    case 'endsWith':
      return mode === 'insensitive' ? f.ilike(`%${v}`) : f.like(`%${v}`);
    case 'isNull':
      return v ? f.isNull() : f.isNotNull();
    default:
      throw new Error(`Unsupported where operator "${op}" in the Prisma 8 compatibility client`);
  }
}

/**
 * Builds the new-API condition for a legacy `where` object. Keys holding
 * `undefined` are skipped, as Prisma ORM 6/7 did. Returns the combined
 * condition, or `undefined` when nothing matched.
 */
function buildCondition(get: FieldGetter, where: unknown, model?: string): any {
  if (!isPlainObject(where)) return undefined;
  const parts: any[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (key === 'AND' || key === 'and') {
      const list = Array.isArray(value) ? value : [value];
      for (const w of list) {
        const cond = buildCondition(get, w, model);
        if (cond !== undefined) parts.push(cond);
      }
      continue;
    }
    if (key === 'OR' || key === 'or') {
      const list = (Array.isArray(value) ? value : [value])
        .map((w) => buildCondition(get, w, model))
        .filter((c) => c !== undefined);
      if (list.length > 0) parts.push(list.length === 1 ? list[0] : or(...list));
      continue;
    }
    if (key === 'NOT' || key === 'not') {
      const cond = buildCondition(get, value, model);
      if (cond !== undefined) parts.push(not(cond));
      continue;
    }
    const f = get(key);
    if (f === undefined) throw new Error(`Unknown field "${key}" in where clause of "${model ?? '?'}"`);
    if (value === null) {
      parts.push(f.isNull());
      continue;
    }
    if (isPlainObject(value) && isRelationObject(value)) {
      for (const [rk, rv] of Object.entries(value)) {
        if (rv === undefined) continue;
        if (rk === 'is') {
          const cond = buildCondition((n) => f[n], rv, model);
          if (cond !== undefined) parts.push(f.some(cond));
        } else if (rk === 'isNot') {
          const cond = buildCondition((n) => f[n], rv, model);
          if (cond !== undefined) parts.push(not(f.some(cond)));
        } else if (rk === 'some') {
          const cond = buildCondition((n) => f[n], rv, model);
          parts.push(cond !== undefined ? f.some(cond) : f.some());
        } else if (rk === 'none') {
          const cond = buildCondition((n) => f[n], rv, model);
          parts.push(cond !== undefined ? f.none(cond) : f.none());
        } else if (rk === 'every') {
          const cond = buildCondition((n) => f[n], rv, model);
          parts.push(f.every(cond));
        }
      }
      continue;
    }
    if (isPlainObject(value) && isOperatorObject(value)) {
      const mode = value.mode;
      const sub: any[] = [];
      for (const [op, v] of Object.entries(value)) {
        if (v === undefined || op === 'mode') continue;
        sub.push(applyOperator(f, op, v, mode));
      }
      if (sub.length === 1) parts.push(sub[0]);
      else if (sub.length > 1) parts.push(and(...sub));
      continue;
    }
    if (isPlainObject(value) || Array.isArray(value)) {
      // Plain object/array value: a Json column value, or a nested to-one
      // relation condition (e.g. `{ user: { id } }`).
      const rel = model ? MODELS[model]?.relations?.[key] : undefined;
      const codec = model ? MODELS[model]?.fields?.[key]?.type?.codecId : undefined;
      if (rel) {
        const cond = buildCondition((n) => f[n], value, rel.to.model);
        parts.push(f.some(cond));
      } else if (codec === 'pg/jsonb@1' || codec === 'pg/json@1') {
        parts.push(f.eq(value));
      } else {
        parts.push(f.eq(value));
      }
      continue;
    }
    parts.push(f.eq(value));
  }
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : and(...parts);
}

function whereClause(collection: any, where: unknown, model: string): any {
  if (!isPlainObject(where) || Object.keys(where).length === 0) return collection;
  return collection.where((m: any) => buildCondition((n: string) => m[n], where, model));
}

function writeFilter(collection: any, where: unknown, model: string): any {
  if (!isPlainObject(where) || Object.keys(where).length === 0) return collection.where(all());
  return collection.where((m: any) => buildCondition((n: string) => m[n], where, model));
}

/* ── orderBy / take / skip / cursor ─────────────────────────────────────── */

function buildOrderBy(orderBy: unknown): any[] {
  const orders = Array.isArray(orderBy) ? orderBy : orderBy !== undefined ? [orderBy] : [];
  const out: any[] = [];
  for (const entry of orders) {
    if (!isPlainObject(entry)) continue;
    for (const [field, dir] of Object.entries(entry)) {
      if (dir === undefined) continue;
      if (isPlainObject(dir) && dir._count !== undefined) {
        const d = dir._count === 'desc' ? 'desc' : 'asc';
        out.push((m: any) => m[field].count()[d]());
      } else {
        const d = dir === 'desc' ? 'desc' : 'asc';
        out.push((m: any) => m[field][d]());
      }
    }
  }
  return out;
}

function applyOrderBy(collection: any, orderBy: unknown): any {
  const orders = buildOrderBy(orderBy);
  if (orders.length === 0) return collection;
  return collection.orderBy(orders.length === 1 ? orders[0] : orders);
}

/* ── Data (create/update) translation ───────────────────────────────────── */

const NESTED_WRITE_KEYS = ['set', 'connect', 'connectOrCreate', 'create', 'update', 'disconnect', 'delete'];

function translateData(model: string, data: unknown): any {
  if (!isPlainObject(data)) return data;
  const meta = MODELS[model];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const rel = meta?.relations?.[key];
    if (rel && isPlainObject(value)) {
      const keys = Object.keys(value);
      if (keys.length > 0 && keys.every((k) => NESTED_WRITE_KEYS.includes(k))) {
        out[key] = (r: any) => {
          if (value.set !== undefined) return r.set(value.set);
          if (value.connect !== undefined) return r.connect(value.connect);
          if (value.connectOrCreate !== undefined) return r.connectOrCreate(value.connectOrCreate);
          if (value.create !== undefined) return r.create(value.create);
          if (value.update !== undefined) return r.update(value.update);
          if (value.disconnect !== undefined) return r.disconnect(value.disconnect === true ? undefined : value.disconnect);
          if (value.delete !== undefined) return r.delete(value.delete === true ? undefined : value.delete);
          throw new Error(`Unsupported nested relation write on "${model}.${key}"`);
        };
        continue;
      }
    }
    out[key] = value;
  }
  return out;
}

/* ── include / select translation ───────────────────────────────────────── */

type CountPath = string[];

/** Statically collects the `_count` include paths a spec reduces, e.g. `["wallets"]`. */
function countPathsOf(spec: unknown, model: string | undefined, prefix: CountPath = []): CountPath[] {
  if (spec === true || spec === undefined || spec === null || !isPlainObject(spec)) return [];
  const out: CountPath[] = [];
  const meta = model ? MODELS[model] : undefined;
  for (const group of ['include', 'select'] as const) {
    const inner = spec[group];
    if (!isPlainObject(inner)) continue;
    for (const [key, sub] of Object.entries(inner)) {
      if (sub === undefined || !meta?.relations?.[key]) continue;
      const target = meta.relations[key].to.model;
      if (isPlainObject(sub) && sub._count !== undefined) {
        out.push([...prefix, key]);
        continue;
      }
      out.push(...countPathsOf(sub, target, [...prefix, key]));
    }
  }
  return out;
}

/** Applies a legacy include/select spec to an included-branch collection. */
function applySpecToBranch(branch: any, spec: unknown, model: string): any {
  if (spec === true || spec === undefined || spec === null || !isPlainObject(spec)) return branch;
  let b = branch;
  const meta = MODELS[model];
  if (spec.where !== undefined) {
    b = whereClause(b, spec.where, model);
  }
  if (spec.orderBy !== undefined) b = applyOrderBy(b, spec.orderBy);
  if (spec.take !== undefined && spec.take !== null && (spec.take as number) >= 0) b = b.limit(spec.take as number);
  if (spec.skip !== undefined && spec.skip !== null && !spec.cursor) b = b.offset(spec.skip as number);
  if (isPlainObject(spec.select)) {
    const scalars = Object.keys(spec.select).filter(
      (k) => spec.select![k] && k !== '_count' && !meta?.relations?.[k]
    );
    if (scalars.length > 0) b = b.select(...scalars);
    for (const [k, sub] of Object.entries(spec.select)) {
      if (!sub || k === '_count' || !meta?.relations?.[k]) continue;
      if (isPlainObject(sub) && sub._count !== undefined) {
        b = b.include(k, (c: any) => c.count());
        continue;
      }
      const target = meta.relations[k].to.model;
      b = b.include(k, (c: any) => applySpecToBranch(c, sub, target));
    }
  } else if (isPlainObject(spec.include)) {
    for (const [k, sub] of Object.entries(spec.include)) {
      if (sub === undefined || !meta?.relations?.[k]) continue;
      if (isPlainObject(sub) && sub._count !== undefined) {
        b = b.include(k, (c: any) => c.count());
        continue;
      }
      const target = meta.relations[k].to.model;
      b = b.include(k, (c: any) => applySpecToBranch(c, sub, target));
    }
  }
  return b;
}

function applyQuerySpec(collection: any, args: any, model: string): any {
  let c = collection;
  if (args?.include !== undefined) {
    const meta = MODELS[model];
    for (const [k, sub] of Object.entries(args.include as Record<string, unknown>)) {
      if (sub === undefined || !meta?.relations?.[k]) continue;
      if (isPlainObject(sub) && sub._count !== undefined) {
        c = c.include(k, (b: any) => b.count());
        continue;
      }
      const target = meta.relations[k].to.model;
      c = c.include(k, (b: any) => applySpecToBranch(b, sub, target));
    }
  } else if (args?.select !== undefined && isPlainObject(args.select)) {
    const meta = MODELS[model];
    const scalars = Object.keys(args.select).filter(
      (k) => (args.select as Record<string, unknown>)[k] && k !== '_count' && !meta?.relations?.[k]
    );
    if (scalars.length > 0) c = c.select(...scalars);
    for (const [k, sub] of Object.entries(args.select as Record<string, unknown>)) {
      if (!sub || k === '_count' || !meta?.relations?.[k]) continue;
      if (isPlainObject(sub) && sub._count !== undefined) {
        c = c.include(k, (b: any) => b.count());
        continue;
      }
      const target = meta.relations[k].to.model;
      c = c.include(k, (b: any) => applySpecToBranch(b, sub, target));
    }
  }
  return c;
}

/** Reshapes `_count` includes back into the legacy `row._count.<rel>` shape. */
function reshapeRow(row: any, args: any, model?: string): any {
  if (!row || typeof row !== 'object' || !args) return row;
  const paths = countPathsOf(args.include ?? args.select, model);
  if (paths.length === 0) return row;
  for (const path of paths) {
    let node = row;
    let holder: any = null;
    let lastKey = '';
    for (const seg of path) {
      holder = node;
      lastKey = seg;
      node = node?.[seg];
    }
    if (holder && lastKey in holder) {
      holder._count = { ...(holder._count ?? {}), [lastKey]: holder[lastKey] };
      delete holder[lastKey];
    }
  }
  return row;
}

/* ── The compat client ──────────────────────────────────────────────────── */

export interface CompatCore {
  /** The ORM lane: `db.orm` for the root client, `tx.orm` inside a transaction. */
  readonly orm: any;
  /** Runs a read plan, returning rows. */
  queryPlan(plan: unknown): Promise<any[]>;
  /** Runs a write plan, returning the affected row count. */
  executePlan(plan: unknown): Promise<number>;
  /** Raw SQL with positional parameters, returning rows. */
  queryRaw(text: string, params: unknown[]): Promise<any[]>;
  /** Raw SQL with positional parameters, returning the affected row count. */
  executeRaw(text: string, params: unknown[]): Promise<number>;
  /** Verifies connectivity (used by `$connect`). */
  ping(): Promise<void>;
  /** Interactive transaction over the same connection. */
  transaction<T>(fn: (tx: LegacyPrismaClient) => Promise<T>, options?: { isolationLevel?: string }): Promise<T>;
}

class CompatClient {
  constructor(private readonly core: CompatCore) {}

  private collection(model: string): any {
    const c = this.core.orm.public[model];
    if (!c) throw new Error(`Unknown model "${model}"`);
    return c;
  }

  private async finishMany(c: any, args: any, model: string): Promise<any[]> {
    let rows = await c.all();
    if (Array.isArray(rows) && args) rows = rows.map((row: any) => reshapeRow(row, args, model));
    return rows;
  }

  delegate(model: string): Record<string, any> {
    const collection = () => this.collection(model);

    const pageAndSpec = (c0: any, args: any, write: boolean): any => {
      let c = write ? writeFilter(c0, args?.where, model) : whereClause(c0, args?.where, model);
      if (!write) c = applyOrderBy(c, args?.orderBy);
      if (args?.cursor) c = c.cursor(args.cursor);
      else if (args?.skip) c = c.offset(args.skip);
      if (args?.take !== undefined && args?.take !== null && (args.take as number) >= 0 && !write) c = c.limit(args.take);
      if (!write) c = applyQuerySpec(c, args, model);
      return c;
    };

    return {
      findMany: async (args: any = {}) => this.finishMany(pageAndSpec(collection(), args, false), args, model),

      findFirst: async (args: any = {}) => {
        const rows = await this.finishMany(pageAndSpec(collection(), { ...args, take: 1 }, false), args, model);
        return rows.length > 0 ? rows[0] : null;
      },

      findFirstOrThrow: async (args: any = {}) => {
        const row = await this.findFirst(args);
        if (row === null) throw new RecordNotFoundError(model);
        return row;
      },

      findUnique: async (args: any = {}) => {
        const rows = await this.finishMany(pageAndSpec(collection(), args, false), args, model);
        return rows.length > 0 ? rows[0] : null;
      },

      findUniqueOrThrow: async (args: any = {}) => {
        const row = await this.findUnique(args);
        if (row === null) throw new RecordNotFoundError(model);
        return row;
      },

      create: async (args: any = {}) => {
        const c = applyQuerySpec(collection(), args, model);
        const row = await c.create(translateData(model, args.data));
        return reshapeRow(row, args, model);
      },

      createMany: async (args: any = {}) => {
        const list = Array.isArray(args?.data) ? args.data : args?.data ? [args.data] : [];
        if (list.length === 0) return { count: 0 };
        await collection().createAll(list.map((d: unknown) => translateData(model, d)));
        return { count: list.length };
      },

      createManyAndReturn: async (args: any = {}) => {
        const list = Array.isArray(args?.data) ? args.data : args?.data ? [args.data] : [];
        if (list.length === 0) return [];
        return collection().createAll(list.map((d: unknown) => translateData(model, d)));
      },

      update: async (args: any = {}) => {
        const data = translateData(model, args.data);
        let c = pageAndSpec(collection(), args, true);
        if (args.select && isPlainObject(args.select)) {
          const scalars = Object.keys(args.select).filter((k) => args.select[k]);
          if (scalars.length > 0) c = c.select(...scalars);
        }
        const row = await c.updateFirst(data);
        if (row === null || row === undefined) throw new RecordNotFoundError(model);
        if (args.include) return this.findUnique({ where: args.where, include: args.include });
        return reshapeRow(row, args, model);
      },

      upsert: async (args: any = {}) => {
        const c = writeFilter(collection(), args.where, model);
        return c.upsert({
          create: translateData(model, args.create),
          update: translateData(model, args.update),
        });
      },

      updateMany: async (args: any = {}) => {
        const c = writeFilter(collection(), args?.where, model);
        const count = await c.updateAndCount(translateData(model, args?.data));
        return { count };
      },

      delete: async (args: any = {}) => {
        const c = writeFilter(collection(), args.where, model);
        const row = await c.deleteFirst();
        if (row === null || row === undefined) throw new RecordNotFoundError(model);
        return reshapeRow(row, args, model);
      },

      deleteMany: async (args: any = {}) => {
        const c = writeFilter(collection(), args?.where, model);
        const count = await c.deleteAndCount();
        return { count };
      },

      count: async (args: any = {}) => {
        let c = whereClause(collection(), args?.where, model);
        if (args?.skip) c = c.offset(args.skip);
        if (args?.take !== undefined && args?.take !== null) c = c.limit(args.take);
        const result = await c.aggregate((a: any) => ({ n: a.count() }));
        return result.n;
      },

      aggregate: async (args: any = {}) => {
        let c = whereClause(collection(), args?.where, model);
        if (args?.skip) c = c.offset(args.skip);
        if (args?.take !== undefined && args?.take !== null) c = c.limit(args.take);
        const spec: Record<string, (a: any) => any> = {};
        if (args._count === true) spec['_count'] = (a) => a.count();
        else if (isPlainObject(args._count)) {
          for (const f of Object.keys(args._count)) if (args._count[f]) spec[`_count.${f}`] = (a) => a.count();
          if (Object.keys(spec).length === 0) spec['_count'] = (a) => a.count();
        }
        for (const legacyKey of ['_sum', '_avg', '_min', '_max'] as const) {
          const agg = { _sum: 'sum', _avg: 'avg', _min: 'min', _max: 'max' }[legacyKey];
          if (isPlainObject(args[legacyKey])) {
            for (const f of Object.keys(args[legacyKey])) {
              if (!args[legacyKey][f]) continue;
              spec[`${legacyKey}.${f}`] = (a: any) => a[agg](f);
            }
          }
        }
        const result = await c.aggregate((a: any) => {
          const out: Record<string, unknown> = {};
          for (const [key, fn] of Object.entries(spec)) out[key] = fn(a);
          return out;
        });
        const reshaped: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(result)) {
          if (key.includes('.')) {
            const [group, field] = key.split('.');
            reshaped[group] = { ...((reshaped[group] as object) ?? {}), [field]: value };
          } else {
            reshaped[key] = value;
          }
        }
        return reshaped;
      },

      groupBy: async (args: any = {}) => {
        let c = whereClause(collection(), args?.where, model);
        let g = c.groupBy(...(args?.by ?? []));
        if (args?.skip) g = g.offset(args.skip);
        if (args?.take !== undefined && args?.take !== null) g = g.limit(args.take);
        const wantCount = args?._count !== undefined;
        const sums = isPlainObject(args?._sum) ? Object.keys(args._sum).filter((f) => args._sum[f]) : [];
        const rows = await g.aggregate((a: any) => {
          const out: Record<string, unknown> = {};
          if (wantCount) out['_count._all'] = a.count();
          for (const f of sums) out[`_sum.${f}`] = a.sum(f);
          return out;
        });
        const list = (Array.isArray(rows) ? rows : [rows]) as Record<string, unknown>[];
        const remapped = list.map((row) => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            if (k.includes('.')) {
              const [group, field] = k.split('.');
              out[group] = { ...((out[group] as object) ?? {}), [field]: v };
            } else {
              out[k] = v;
            }
          }
          return out;
        });
        if (args?.orderBy) {
          const orders = Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy];
          for (const entry of orders.reverse()) {
            if (!isPlainObject(entry)) continue;
            for (const [field, dir] of Object.entries(entry)) {
              const desc = dir === 'desc';
              remapped.sort((a: any, b: any) => {
                const av = field === '_count' ? a._count?._all : a[field];
                const bv = field === '_count' ? b._count?._all : b[field];
                if (av === bv) return 0;
                return (av < bv ? -1 : 1) * (desc ? -1 : 1);
              });
            }
          }
        }
        return remapped;
      },
    };
  }

  /* ── Legacy $-methods ──────────────────────────────────────────────── */

  async $connect(): Promise<void> {
    return this.core.ping();
  }

  async $disconnect(): Promise<void> {
    // The shared pool is managed by the client owner; nothing to do here.
  }

  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<any[]> {
    const { text, params } = rawSqlParams(strings, values);
    return this.core.queryRaw(text, params.map(toParamValue));
  }

  async $queryRawUnsafe(text: string, ...params: unknown[]): Promise<any[]> {
    return this.core.queryRaw(text, params.map(toParamValue));
  }

  async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number> {
    const { text, params } = rawSqlParams(strings, values);
    return this.core.executeRaw(text, params.map(toParamValue));
  }

  async $executeRawUnsafe(text: string, ...params: unknown[]): Promise<number> {
    return this.core.executeRaw(text, params.map(toParamValue));
  }

  $transaction<T>(arg: unknown, options?: { isolationLevel?: string }): Promise<T> {
    if (typeof arg === 'function') {
      return this.core.transaction(async (tx: LegacyPrismaClient) => (arg as (tx: LegacyPrismaClient) => Promise<T>)(tx), options);
    }
    // Sequential form: run each promise in order (atomicity is not provided).
    return (async () => {
      const results: unknown[] = [];
      for (const p of arg as Promise<unknown>[]) results.push(await p);
      return results as T;
    })();
  }

  $on(): void {
    /* legacy extension point — no-op */
  }

  $use(): void {
    /* legacy middleware — no-op */
  }

  $extends(): void {
    /* legacy extension — no-op */
  }
}

export interface LegacyPrismaClient {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<any[]>;
  $queryRawUnsafe(text: string, ...params: unknown[]): Promise<any[]>;
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  $executeRawUnsafe(text: string, ...params: unknown[]): Promise<number>;
  $transaction<T>(arg: ((tx: LegacyPrismaClient) => Promise<T>) | Promise<unknown>[], options?: { isolationLevel?: string }): Promise<T>;
  [model: string]: any;
}

/** Wraps a `CompatClient` so `client.<model>` returns legacy delegates. */
export function createCompatClient(core: CompatCore): LegacyPrismaClient {
  const client = new CompatClient(core);
  const delegates = new Map<string, any>();
  return new Proxy(client, {
    get(target, prop) {
      if (typeof prop !== 'string') return Reflect.get(target, prop);
      if (prop.startsWith('$')) return Reflect.get(target, prop);
      const model = resolveModel(prop);
      if (model) {
        let d = delegates.get(model);
        if (!d) {
          d = target.delegate(model);
          delegates.set(model, d);
        }
        return d;
      }
      return Reflect.get(target, prop);
    },
    has(target, prop) {
      if (typeof prop === 'string' && resolveModel(prop)) return true;
      return Reflect.has(target, prop);
    },
  }) as unknown as LegacyPrismaClient;
}

/* ── Raw SQL helpers ────────────────────────────────────────────────────── */

/** Turns a legacy `$queryRaw` tagged template into parameterized SQL text. */
export function rawSqlParams(strings: TemplateStringsArray, values: unknown[]): { text: string; params: unknown[] } {
  let text = '';
  const params: unknown[] = [];
  for (let i = 0; i < strings.length; i++) {
    text += strings[i];
    if (i < values.length) {
      params.push(values[i]);
      text += `$${i + 1}`;
    }
  }
  return { text, params };
}

export function toParamValue(v: unknown): unknown {
  if (v instanceof BigNumber) return v.toString();
  if (isPlainObject(v) || Array.isArray(v)) return JSON.stringify(v);
  return v;
}

export { BigNumber };

/* ── Core factories ─────────────────────────────────────────────────────── */

/** Builds a `CompatCore` from the ORM lane of a Prisma ORM 8 client and a raw pool. */
export function coreFromDb(db: any, pool: Pool): CompatCore {
  return {
    orm: db.orm,
    queryPlan: async (plan) => {
      const rows = await db.query(plan);
      return Array.isArray(rows) ? rows : [rows];
    },
    executePlan: async (plan) => {
      const res = await db.execute(plan);
      return res.affectedRows;
    },
    queryRaw: async (text, params) => {
      const res = await pool.query(text, params as never[]);
      return res.rows;
    },
    executeRaw: async (text, params) => {
      const res = await pool.query(text, params as never[]);
      return res.rowCount ?? 0;
    },
    ping: async () => {
      await pool.query('SELECT 1');
    },
    transaction: async <T>(fn: (tx: LegacyPrismaClient) => Promise<T>, options?: { isolationLevel?: string }) =>
      db.transaction(async (tx: any) => fn(compatForTx(tx, pool)), options),
  };
}

/** Builds a compat client for a transaction context (`tx`). */
function compatForTx(tx: any, pool: Pool): LegacyPrismaClient {
  const core: CompatCore = {
    orm: tx.orm,
    queryPlan: async (plan) => {
      const rows = await tx.query(plan);
      return Array.isArray(rows) ? rows : [rows];
    },
    executePlan: async (plan) => {
      const res = await tx.execute(plan);
      return res.affectedRows;
    },
    queryRaw: async (text, params) => {
      // Raw SQL inside a transaction runs through the shared pool, which is
      // not transaction-scoped; only safe for reads outside the tx window.
      const res = await pool.query(text, params as never[]);
      return res.rows;
    },
    executeRaw: async (text, params) => {
      const res = await pool.query(text, params as never[]);
      return res.rowCount ?? 0;
    },
    ping: async () => undefined,
    transaction: async <T>(fn: (tx2: LegacyPrismaClient) => Promise<T>) =>
      tx.transaction(async (inner: any) => fn(compatForTx(inner, pool))),
  };
  return createCompatClient(core);
}

/** A pg pool for a connection string, tuned like the legacy client did. */
export function poolFromUrl(url: string, poolConfig?: { max?: number; connectionTimeoutMillis?: number; idleTimeoutMillis?: number }): Pool {
  return new Pool({
    connectionString: url,
    ...poolConfig,
  });
}

/** Builds a `CompatCore` from a connection string (dev scripts, tests). */
export function coreFromUrl(url: string, poolConfig?: { max?: number; connectionTimeoutMillis?: number; idleTimeoutMillis?: number }): CompatCore {
  const pool = poolFromUrl(url, poolConfig);
  const db = createPostgresClientDefault({ contract, pg: pool as never });
  return coreFromDb(db, pool);
}

/** The `Prisma` namespace shim the legacy call sites import. */
export const Prisma = {
  Decimal: BigNumber,
  TransactionIsolationLevel: {
    ReadUncommitted: 'ReadUncommitted',
    ReadCommitted: 'ReadCommitted',
    RepeatableRead: 'RepeatableRead',
    Serializable: 'Serializable',
  } as const,
  PrismaClientKnownRequestError: RecordNotFoundError,
};

export type Prisma = {
  Decimal: BigNumber;
  InputJsonValue: unknown;
  InputJsonObject: Record<string, unknown>;
  TransactionIsolationLevel: 'ReadUncommitted' | 'ReadCommitted' | 'RepeatableRead' | 'Serializable';
  TransactionClient: LegacyPrismaClient;
  PrismaClientKnownRequestError: RecordNotFoundError;
  WalletUpdateInput: Record<string, unknown>;
};

export { isPgPool };
