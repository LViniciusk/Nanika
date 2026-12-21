// Benchmark only. One unlocked, flat file list, ascending name. Never shipped.
import { normalizeSearchText } from '../src/shared/utils/search-text.ts';

const collator = new Intl.Collator();
const compare = (a, b) => collator.compare(a.key, b.key) || a.id - b.id;
let order = [];

function merge(changed, removed) {
  const omit = new Set(removed);
  const inserted = changed.map(({ id, name }) => {
    omit.add(id);
    return { id, key: name.toLowerCase(), normalized: normalizeSearchText(name) };
  });
  inserted.sort(compare);
  if (order.length === 0) {
    order = inserted;
    return;
  }
  const next = [];
  let i = 0;
  for (const row of order) {
    if (omit.has(row.id)) continue;
    while (i < inserted.length && compare(inserted[i], row) < 0) next.push(inserted[i++]);
    next.push(row);
  }
  while (i < inserted.length) next.push(inserted[i++]);
  order = next;
}

globalThis.onmessage = ({ data }) => {
  if (data.reset) order = [];
  if (data.changed) merge(data.changed, data.removed);
  const q = normalizeSearchText(data.query);
  const ids = [];
  let matches = 0;
  for (const row of order) {
    if (!row.normalized.includes(q)) continue;
    if (matches >= data.start && ids.length < data.size) ids.push(row.id);
    matches++;
  }
  globalThis.postMessage({ ids, matches });
};
