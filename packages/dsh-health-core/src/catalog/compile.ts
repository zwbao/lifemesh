import { isDeepStrictEqual } from 'node:util';
import type { Catalog, Definition, Source } from './index.ts';
import { definitionFor, describe, fingerprint, type Signal, type Vocabulary } from './discovery.ts';
import { tryConvertUnit } from '../util/units.ts';

export class Hold extends Error {
  constructor(publicReason: string) { super(publicReason); this.name = 'Hold'; }
}

function overlapping(a: Source, b: Source): boolean {
  if (a.type === 'fhir' && b.type === 'fhir') return isDeepStrictEqual(a.coding, b.coding);
  return isDeepStrictEqual(a, b);
}

/** Only exact, predeclared public bindings can produce changes. An existing mapping keeps its original identity. */
export function compile(base: Catalog, v: Vocabulary, s: Signal) {
  const { marker, sources } = describe(v, s);
  const id = 'measure.' + marker.id.slice(0, 36) + '.' + fingerprint(JSON.stringify([marker.id, s.context])).slice(0, 20);
  const draft = definitionFor(v, s, id);
  return { ...mergeBinding(base,draft,s.unit), marker, sources };
}

/** Reuse an accepted local mapping on a new base after checking its identity and supported units again. */
export function mergeBinding(base: Catalog, draft: Definition, unit: string) {
  const {id,sources} = draft;
  if (base.withdrawn.includes(id)) throw new Hold('withdrawn');
  const existing = base.definitions.filter(d => d.id === id ||
    (d.kind === draft.kind && d.method === draft.method && d.specimen === draft.specimen &&
      d.device === draft.device && d.windowSeconds === draft.windowSeconds &&
      d.sources.some(a => sources.some(b => overlapping(a, b)))));
  if (existing.length > 1) throw new Hold('ambiguous_existing');
  const prior = existing[0];
  if (!prior) {
    return { operation: 'create' as const, definition: draft };
  }
  if (prior.value.type !== 'quantity' || prior.kind !== draft.kind || prior.method !== draft.method ||
    prior.specimen !== draft.specimen || prior.device !== draft.device || prior.windowSeconds !== draft.windowSeconds) {
    throw new Hold('semantic_conflict');
  }
  const additions = sources.filter(s => !prior.sources.some(p => isDeepStrictEqual(p, s)));
  const units = prior.value.allowedUnits;
  if (!additions.length && units.includes(unit)) throw new Hold('already_supported');
  if (!units.includes(unit) && tryConvertUnit(1, unit, prior.value.unit) === undefined) throw new Hold('incompatible_unit');
  const definition: Definition = { ...prior, revision: prior.revision + 1, sources: [...prior.sources, ...additions],
    value: { ...prior.value, allowedUnits: [...new Set([...units, unit])] } };
  return { operation: 'extend' as const, definition };
}

