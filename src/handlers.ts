// One handler per operation in spec/schema.graphql, as plain parameterized
// SQL through the transaction the runtime gives each one. No handler names
// the tenant: the transaction is already confined to it, and tenant_id
// defaults to it. Roles, scopes, ID decoding and idempotency keys are the
// runtime's; the schema's @allow says who may call what.
import type { TransactionSql } from 'postgres';
import { badInput, declaredError, decodeId, encodeId, newId, type Handler } from 'service-surfaces-host';

interface ItemRow {
  id: string;
  title: string;
  kind: string;
  status: string;
}

/** The database keeps the entity spec's lower-case values; the schema's enums are upper case. */
const toItem = (row: ItemRow) => ({ id: row.id, title: row.title, kind: row.kind.toUpperCase(), status: row.status.toUpperCase() });

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
/**
 * The longest title, in characters. The spec calls a title short text without
 * a number; this keeps every title well inside what the unique index on it
 * can hold (a few kilobytes), so a long one is refused as bad input rather
 * than failing in the database.
 */
export const MAX_TITLE_LENGTH = 500;

const notFound = () => declaredError('NotFound', { message: 'No item has this ID.' });

/**
 * A title is untrusted text, saved and returned exactly as given: nothing
 * trims, folds or checks it beyond being there and fitting. Empty counts as
 * missing, which is what an unset title is on Connect.
 */
function checkTitle(title: string): void {
  if (title.length === 0) throw badInput('A title is required.');
  if (!title.isWellFormed()) throw badInput('A title must be well-formed Unicode text (no unpaired surrogates).');
  if ([...title].length > MAX_TITLE_LENGTH) throw badInput(`A title can be at most ${MAX_TITLE_LENGTH} characters.`);
}

const addItem: Handler<{ title: string; kind: string }> = async ({ tx, args }) => {
  checkTitle(args.title);
  // The unique key on the title decides: an insert that meets an existing
  // title (or one another transaction is adding right now, once that one
  // commits) does nothing, and the existing item is reported. If that item
  // is removed between the two statements, the insert is tried again.
  for (let attempt = 0; attempt < 3; attempt++) {
    const [created] = await tx<ItemRow[]>`
      insert into item (id, title, kind) values (${newId()}, ${args.title}, ${args.kind.toLowerCase()})
      on conflict (tenant_id, title) do nothing
      returning id, title, kind, status`;
    if (created) return { item: toItem(created) };
    const [existing] = await tx<ItemRow[]>`select id, title, kind, status from item where title = ${args.title}`;
    if (existing) {
      return {
        item: null,
        errors: [declaredError('TitleTaken', { message: 'An item with exactly this title is already on the list.', item: toItem(existing) })],
      };
    }
  }
  throw new Error('addItem: the title was taken and freed again three times in a row');
};

/**
 * Pages roughly in creation order (IDs are UUIDv7, made when the handler runs, not at commit). The cursor is the wire-form ID
 * of the last item on the page before. No statuses means every item; an
 * empty list asks for no status, so it lists nothing.
 */
const items: Handler<{ statuses?: string[] | null; first?: number | null; after?: string | null }> = async ({ tx, args }) => {
  const first = args.first ?? DEFAULT_PAGE_SIZE;
  if (first < 1) throw badInput('first must be at least 1.');
  const limit = Math.min(first, MAX_PAGE_SIZE);
  let after: string | null = null;
  if (args.after != null) {
    after = decodeId(args.after) ?? null;
    if (after === null) throw badInput('after must be a cursor, as given in next.');
  }
  const statuses = args.statuses?.map((s) => s.toLowerCase()) ?? null;
  if (statuses !== null && statuses.length === 0) return { items: [], next: null };
  const rows = await tx<ItemRow[]>`
    select id, title, kind, status from item
    where (${statuses === null}::boolean or status = any(${statuses ?? []}::text[]))
      and (${after}::uuid is null or id > ${after}::uuid)
    order by id
    limit ${limit + 1}`;
  const page = rows.slice(0, limit);
  const next = rows.length > limit ? encodeId(page.at(-1)!.id) : null;
  return { items: page.map(toItem), next };
};

const removeItem: Handler<{ id: string }> = async ({ tx, args }) => {
  const [removed] = await tx<{ id: string }[]>`delete from item where id = ${args.id} returning id`;
  return removed ? { id: removed.id } : { id: null, errors: [notFound()] };
};

/**
 * Moves an item to `to` unless it is obtained, which is final. Marking an
 * item with the status it already has is allowed (searching and obtaining
 * repeat freely). `whenObtained` is the operation's declared error for an
 * obtained item.
 */
async function markItem(tx: TransactionSql, id: string, to: 'searching' | 'obtaining' | 'obtained', whenObtained: () => object) {
  const [updated] = await tx<ItemRow[]>`
    update item set status = ${to} where id = ${id} and status <> 'obtained'
    returning id, title, kind, status`;
  if (updated) return { item: toItem(updated) };
  const [existing] = await tx<{ status: string }[]>`select status from item where id = ${id}`;
  return { item: null, errors: [existing ? whenObtained() : notFound()] };
}

const markItemSearching: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'searching', () => declaredError('SearchingAfterObtained', { message: 'The item is obtained, so it can’t be marked searching.' }));

const markItemObtaining: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'obtaining', () => declaredError('ObtainingAfterObtained', { message: 'The item is obtained, so it can’t be marked obtaining.' }));

const markItemObtained: Handler<{ id: string }> = ({ tx, args }) =>
  markItem(tx, args.id, 'obtained', () => declaredError('AlreadyObtained', { message: 'The item is already obtained.' }));

export const handlers: Readonly<Record<string, Handler>> = {
  items,
  addItem,
  removeItem,
  markItemSearching,
  markItemObtaining,
  markItemObtained,
};
