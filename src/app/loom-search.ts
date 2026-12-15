export const normalizeSearch = (text: string) => text.normalize('NFKC').toLowerCase().trim()

export function searchRank(query: string, title: string, meta: string, terms = '') {
  title = normalizeSearch(title)
  const label = title + ' ' + normalizeSearch(meta), haystack = label + ' ' + normalizeSearch(terms)
  const tokens = query.split(/\s+/u)
  if (!tokens.every(token => haystack.includes(token))) return undefined
  return title === query ? 0 : title.startsWith(query) ? 1 : title.includes(query) ? 2 : tokens.every(token => label.includes(token)) ? 3 : 4
}

export const recordSearchLabel = (kind: 'task' | 'doc', group?: string, draft?: boolean) =>
  [kind === 'task' ? '任务' : draft ? '草稿' : '交付物', group].filter(Boolean).join(' · ')
