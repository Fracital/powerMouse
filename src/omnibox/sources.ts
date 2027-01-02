/**
 * Rows of what a host knows, scored for the omnibox's ranker (after
 * SystemYA src/systemya/omni/sources.ts): its bookmarks, its history and
 * its open tabs. Each takes what it reads as an argument, so a host keeps
 * them wherever it likes.
 */
import {
	canonicalUrl,
	frecentSites,
	hostOf,
	isWebUrl as isWeb,
	scoreUrl,
	urlMatch,
	type FrecentSite,
	type HistoryEntry,
	type PickParts,
	type Suggestion,
} from './rank';

export interface Bookmark {
	url: string;
	title?: string;
	icon?: string | null;
}

export interface OpenTab {
	/** stable while the tab is open */
	id: string | number;
	url: string;
	title?: string;
	icon?: string | null;
	/** switch to the tab */
	activate(): void;
}

/**
 * Only icons this origin serves or holds: a site's own icon address would be
 * fetched by the host's page, outside the transport
 */
export const safeIcon = (icon: unknown): string | undefined => {
	if (typeof icon !== 'string') return undefined;
	if (icon.startsWith('data:image/')) return icon;
	const len = icon.length;
	if (len < 2 || icon.charCodeAt(0) !== 47 || icon.charCodeAt(1) === 47) {
		return undefined;
	}
	for (let i = 1; i < len; i++) {
		const c = icon.charCodeAt(i);
		if (
			!(
				(c >= 97 && c <= 122) ||
				(c >= 65 && c <= 90) ||
				(c >= 48 && c <= 57) ||
				c === 95 ||
				c === 46 ||
				c === 47 ||
				c === 45
			)
		) {
			return undefined;
		}
	}
	return icon;
};

export const siteRow = (
	url: string,
	title: string | undefined,
	icon: string | undefined,
	score: number,
): Suggestion => ({
	kind: 'url',
	id: `url:${canonicalUrl(url)}`,
	title: title || hostOf(url),
	subtitle: hostOf(url),
	icon,
	url,
	displayUrl: url,
	score,
	fill: url,
});

/** a bookmark counts as a site the user goes to often, whatever the history says */
const BOOKMARK_FRECENCY = 4.5;

export const bookmarkRows = (q: string, list: Bookmark[]): Suggestion[] => {
	const out: Suggestion[] = [];
	for (let i = 0; i < list.length; i++) {
		const b = list[i];
		if (!isWeb(b.url)) continue;
		out.push(
			siteRow(
				b.url,
				b.title,
				safeIcon(b.icon),
				scoreUrl(urlMatch(q, b.url, b.title), BOOKMARK_FRECENCY),
			),
		);
	}
	return out;
};

/** the open tabs as "Switch to tab" rows; an open tab beats its page's history row */
export const tabRows = (q: string, tabs: OpenTab[]): Suggestion[] => {
	const out: Suggestion[] = [];
	for (let i = 0; i < tabs.length; i++) {
		const tab = tabs[i];
		if (!isWeb(tab.url)) continue;
		const host = hostOf(tab.url);
		out.push({
			kind: 'tab',
			id: `tab:${tab.id}`,
			title: tab.title || host,
			subtitle: host,
			icon: safeIcon(tab.icon),
			url: tab.url,
			score: q ? urlMatch(q, tab.url, tab.title) * 1.05 : 1,
			fill: tab.url,
			run: () => tab.activate(),
		});
	}
	return out;
};

/** history grouped by page, rebuilt only when the list of visits is another */
let frecentFor: { visits: unknown; sites: FrecentSite[] } | null = null;
const frecent = (visits: HistoryEntry[]) => {
	if (!frecentFor || frecentFor.visits !== visits)
		frecentFor = { visits, sites: frecentSites(visits) };
	return frecentFor.sites;
};

/** the history's sites, by frecency; `forget(url)` makes them removable with Shift+Delete */
export const historyRows = (
	q: string,
	visits: HistoryEntry[],
	forget?: (url: string) => void,
): Suggestion[] => {
	const sites = frecent(visits);
	const out = new Array<Suggestion>(sites.length);
	for (let i = 0; i < sites.length; i++) {
		const s = sites[i];
		const row = siteRow(
			s.url,
			s.title,
			safeIcon(s.icon),
			scoreUrl(urlMatch(q, s.url, s.title), s.frecency),
		);
		if (forget) row.forget = () => forget(s.url);
		out[i] = row;
	}
	return out;
};

/** the empty box's sites: the latest and the most frecent, leaving out pages open in a tab */
export function historyPicks(
	visits: HistoryEntry[],
	openUrls: string[] = [],
): Pick<PickParts, 'recentSites' | 'topSites'> {
	let open: Set<string> | null = null;
	if (openUrls.length > 0) {
		open = new Set<string>();
		for (let i = 0; i < openUrls.length; i++) open.add(canonicalUrl(openUrls[i]));
	}
	const sites = frecent(visits);
	const topSites: Suggestion[] = [];
	const order: number[] = [];
	const times: number[] = [];
	for (let i = 0; i < sites.length; i++) {
		const s = sites[i];
		if (open && open.has(s.canonical)) continue;
		order.push(topSites.length);
		times.push(s.lastAt);
		topSites.push(siteRow(s.url, s.title, safeIcon(s.icon), 1));
	}
	if (order.length > 1) {
		let sorted = true;
		let prev = times[order[0]];
		for (let i = 1; i < order.length; i++) {
			const cur = times[order[i]];
			if (cur > prev) {
				sorted = false;
				break;
			}
			prev = cur;
		}
		if (!sorted) order.sort((a, b) => times[b] - times[a]);
	}
	const recentSites = new Array<Suggestion>(order.length);
	for (let i = 0; i < order.length; i++) recentSites[i] = topSites[order[i]];
	return { recentSites, topSites };
}
