/**
 * A history of the pages a host's tabs reached (after SystemYA
 * src/systemya/omni/history.ts and Fracital's src/libs/browsingHistory.ts),
 * kept only in the browser's localStorage under `key` and never sent
 * anywhere. The newest `cap` visits are kept, newest first.
 *
 * A tab reports where it is again and again (on load, while its page is on
 * show), and its title comes after its address, so a report of the address
 * the tab's last visit already has updates that visit instead of adding one.
 */
import { canonicalUrl, isWebUrl, type HistoryEntry } from './rank';
import { safeIcon } from './sources';

export interface Visit extends HistoryEntry {
	id: string;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface HistoryOptions {
	/** the storage key; `omnibox:visits` by default */
	key?: string;
	/** the most visits kept (5000, Fracital's cap for a history kept only in the browser) */
	cap?: number;
	/** approximate max serialized character budget in storage (512 KiB by default) */
	maxBytes?: number;
	/** max length of a persisted data: icon URL (16 KiB by default) */
	maxIconLength?: number;
	/** where it is kept; the page's localStorage by default */
	store?: Store | null;
}

export interface VisitHistory {
	/** the visits, newest first; parsed again only when the stored copy changed */
	visits(): Visit[];
	/** `tab` (any key) is on `entry.url`; only web pages count */
	record(
		tab: unknown,
		entry: { url: string; title?: string; icon?: unknown },
		now?: number,
	): void;
	/** forget every visit of the page `url` is */
	forget(url: string): void;
	/** forget every visit */
	clear(): void;
}

const isVisit = (v: unknown): v is Visit =>
	!!v &&
	typeof (v as Visit).id === 'string' &&
	typeof (v as Visit).url === 'string' &&
	typeof (v as Visit).title === 'string' &&
	typeof (v as Visit).at === 'number';

const ID_NONCE = Math.random().toString(36).slice(2);
let counter = 0;
const newId = (_now: number) => `${ID_NONCE}${(++counter).toString(36)}`;

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_ICON_LENGTH = 16 * 1024;

const stripIcons = (list: Visit[]): Visit[] => {
	let out: Visit[] | null = null;
	for (let i = 0; i < list.length; i++) {
		const v = list[i];
		if (!v.icon) {
			if (out) out[i] = v;
			continue;
		}
		if (!out) out = list.slice();
		out[i] = { id: v.id, url: v.url, title: v.title, at: v.at };
	}
	return out ?? list;
};

export function visitHistory(options: HistoryOptions = {}): VisitHistory {
	const key = options.key ?? 'omnibox:visits';
	const cap = options.cap ?? 5000;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxIconLength = options.maxIconLength ?? DEFAULT_MAX_ICON_LENGTH;
	const fitIcon = (icon: unknown): string | undefined => {
		const safe = safeIcon(icon);
		if (!safe) return undefined;
		if (safe.startsWith('data:') && safe.length > maxIconLength)
			return undefined;
		return safe;
	};
	const store = (): Store | null => {
		if (options.store !== undefined) return options.store;
		try {
			return globalThis.localStorage ?? null;
		} catch {
			return null;
		}
	};
	let cached: { raw: string | null; visits: Visit[] } = {
		raw: null,
		visits: [],
	};
	/** each tab's latest visit, so a report of the same address (with its title) lands on it */
	const lastByTab = new Map<unknown, string>();

	const visits = (): Visit[] => {
		let raw: string | null = null;
		try {
			raw = store()?.getItem(key) ?? null;
		} catch {
			// storage the page may not read: no history
		}
		if (raw === cached.raw) return cached.visits;
		let list: Visit[] = [];
		try {
			const saved: unknown = JSON.parse(raw ?? '[]');
			if (Array.isArray(saved)) {
				let out: Visit[] | null = null;
				for (let i = 0; i < saved.length; i++) {
					const item = saved[i];
					if (isVisit(item)) {
						if (out) out.push(item);
					} else if (!out) {
						out = saved.slice(0, i) as Visit[];
					}
				}
				list = out ?? (saved as Visit[]);
			}
		} catch {
			// a stored copy that is no list of visits reads as none
		}
		cached = { raw, visits: list };
		return list;
	};
	const save = (list: Visit[]) => {
		const target = store();
		// Trim oldest visits proactively to stay within our character budget so
		// omnibox:visits never crowds out other keys in host localStorage.
		let candidate = list;
		let raw = JSON.stringify(candidate);
		if (raw.length > maxBytes) {
			// First try stripping data: icons before dropping visits.
			const iconless = stripIcons(candidate);
			const iconlessRaw = JSON.stringify(iconless);
			if (iconlessRaw.length <= maxBytes) {
				candidate = iconless;
				raw = iconlessRaw;
			} else {
				candidate = iconless;
				raw = iconlessRaw;
				while (candidate.length > 1 && raw.length > maxBytes) {
					candidate = candidate.slice(
						0,
						Math.max(1, Math.floor(candidate.length * 0.75)),
					);
					raw = JSON.stringify(candidate);
				}
			}
		}
		if (!target) {
			cached = { raw, visits: candidate };
			return;
		}
		const tryWrite = (next: Visit[], serialized: string): boolean => {
			try {
				target.setItem(key, serialized);
				cached = { raw: serialized, visits: next };
				return true;
			} catch {
				return false;
			}
		};
		if (tryWrite(candidate, raw)) return;
		// QuotaExceededError (or tight host localStorage): strip icons first, then
		// LRU-evict oldest visits until the write fits.
		let evicted = stripIcons(candidate);
		if (evicted !== candidate) {
			const evictedRaw = JSON.stringify(evicted);
			if (evictedRaw !== raw && tryWrite(evicted, evictedRaw)) return;
		}
		while (evicted.length > 1) {
			evicted = evicted.slice(0, Math.floor(evicted.length / 2));
			if (tryWrite(evicted, JSON.stringify(evicted))) return;
		}
		// Even a single visit did not fit: clear our stored key so we do not hold
		// stale space, and keep the newest list in memory only.
		try {
			target.removeItem(key);
		} catch {
			// storage unavailable
		}
		cached = { raw: null, visits: candidate };
	};

	return {
		visits,
		record(tab, entry, now = Date.now()) {
			if (!isWebUrl(entry.url)) return;
			const title = entry.title?.trim() ?? '';
			const icon = fitIcon(entry.icon);
			const list = visits();
			const lastId = lastByTab.get(tab);
			let lastIdx = -1;
			if (lastId) {
				for (let i = 0; i < list.length; i++) {
					if (list[i].id === lastId) {
						lastIdx = i;
						break;
					}
				}
			}
			const last = lastIdx >= 0 ? list[lastIdx] : undefined;
			if (last && last.url === entry.url) {
				if ((!title || title === last.title) && (!icon || icon === last.icon))
					return;
				const nextList = list.slice();
				const next: Visit = {
					id: last.id,
					url: last.url,
					title: title || last.title,
					at: last.at,
				};
				if (icon) next.icon = icon;
				else if (last.icon !== undefined) next.icon = last.icon;
				nextList[lastIdx] = next;
				save(nextList);
				return;
			}
			const visit: Visit = {
				id: newId(now),
				url: entry.url,
				title,
				at: now,
			};
			if (icon) visit.icon = icon;
			lastByTab.set(tab, visit.id);
			if (cap <= 0) {
				save([]);
				return;
			}
			const keep = list.length < cap - 1 ? list.length : cap - 1;
			const nextList: Visit[] = new Array(keep + 1);
			nextList[0] = visit;
			for (let i = 0; i < keep; i++) nextList[i + 1] = list[i];
			save(nextList);
		},
		forget(url) {
			const page = canonicalUrl(url);
			const list = visits();
			let out: Visit[] | null = null;
			for (let i = 0; i < list.length; i++) {
				const v = list[i];
				if (canonicalUrl(v.url) === page) {
					if (!out) out = list.slice(0, i);
				} else if (out) {
					out.push(v);
				}
			}
			if (out) save(out);
		},
		clear() {
			lastByTab.clear();
			try {
				store()?.removeItem(key);
			} catch {
				// nothing kept to remove
			}
			cached = { raw: null, visits: [] };
		},
	};
}
