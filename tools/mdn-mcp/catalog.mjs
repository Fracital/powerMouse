/**
 * Loads the compact MDN Web API catalog and implements mdn_search and
 * mdn_get_interface queries.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CATALOG_PATH = resolve(
	__dirname,
	'data',
	'mdn-api-index.json',
);

const MDN_API_BASE = 'https://developer.mozilla.org/en-US/docs/Web/API/';

let cachedCatalog = null;
let cachedLowerMap = null;

export function loadCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
	if (cachedCatalog && catalogPath === DEFAULT_CATALOG_PATH) {
		return cachedCatalog;
	}
	if (!existsSync(catalogPath)) {
		throw new Error(
			`MDN catalog not found at ${catalogPath}. Run: node tools/mdn-mcp/update-catalog.mjs`,
		);
	}
	const raw = JSON.parse(readFileSync(catalogPath, 'utf8'));
	if (catalogPath === DEFAULT_CATALOG_PATH) {
		cachedCatalog = raw;
		cachedLowerMap = new Map();
		for (const key of Object.keys(raw.interfaces)) {
			cachedLowerMap.set(key.toLowerCase(), key);
		}
	}
	return raw;
}

export function resolveInterfaceName(catalog, name) {
	if (!name || typeof name !== 'string') return null;
	const trimmed = name.trim();
	if (Object.prototype.hasOwnProperty.call(catalog.interfaces, trimmed)) {
		return trimmed;
	}
	if (cachedCatalog === catalog && cachedLowerMap) {
		return cachedLowerMap.get(trimmed.toLowerCase()) || null;
	}
	const lower = trimmed.toLowerCase();
	for (const key of Object.keys(catalog.interfaces)) {
		if (key.toLowerCase() === lower) return key;
	}
	return null;
}

export function formatMdnUrl(slug) {
	if (!slug) return MDN_API_BASE;
	if (slug.startsWith('http://') || slug.startsWith('https://')) return slug;
	return MDN_API_BASE + slug;
}

export function listCategories(catalog) {
	const counts = new Map();
	for (const entry of Object.values(catalog.interfaces)) {
		counts.set(entry.c, (counts.get(entry.c) || 0) + 1);
	}
	return [...counts.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([category, count]) => ({ category, interfaces: count }));
}

export function searchCatalog(catalog, params = {}) {
	const query = typeof params.query === 'string' ? params.query.trim() : '';
	const category =
		typeof params.category === 'string' ? params.category.trim() : '';
	const kind = typeof params.kind === 'string' ? params.kind.trim() : 'all';
	const baselineOnly = Boolean(params.baselineOnly);
	const rawLimit = Number.isFinite(params.limit) ? Number(params.limit) : 25;
	const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)));

	const qLower = query.toLowerCase();
	const catLower = category.toLowerCase();
	const tokens = qLower ? qLower.split(/\s+/).filter(Boolean) : [];

	const results = [];

	for (const [ifaceName, entry] of Object.entries(catalog.interfaces)) {
		if (catLower && !entry.c.toLowerCase().includes(catLower)) {
			continue;
		}
		if (baselineOnly && !entry.b) {
			continue;
		}

		const ifaceLower = ifaceName.toLowerCase();
		const catMatch =
			tokens.length === 0 ||
			tokens.every(
				(t) => ifaceLower.includes(t) || entry.c.toLowerCase().includes(t),
			);

		if (kind === 'all' || kind === 'interface') {
			let score = 0;
			if (!qLower) {
				score = entry.b && entry.s && !entry.d ? 50 : 20;
			} else if (ifaceLower === qLower) {
				score = 1000;
			} else if (ifaceLower.startsWith(qLower)) {
				score = 700;
			} else if (ifaceLower.includes(qLower)) {
				score = 500;
			} else if (catMatch) {
				score = 300;
			}

			if (score > 0) {
				if (entry.b && entry.s && !entry.d) score += 25;
				if (entry.d) score -= 40;
				results.push({
					type: 'interface',
					name: ifaceName,
					interface: ifaceName,
					category: entry.c,
					standardTrack: Boolean(entry.s),
					deprecated: Boolean(entry.d),
					experimental: Boolean(entry.e),
					baseline: Boolean(entry.b),
					memberCount: entry.m.length,
					mdnUrl: formatMdnUrl(entry.u),
					score,
				});
			}
		}

		if (qLower && kind !== 'interface') {
			for (const m of entry.m) {
				if (kind !== 'all' && m.k !== kind) continue;
				if (baselineOnly && !m.b) continue;
				const mLower = m.n.toLowerCase();
				const fullLower = `${ifaceLower}.${mLower}`;
				let score = 0;
				if (fullLower === qLower || mLower === qLower) {
					score = 650;
				} else if (mLower.startsWith(qLower) || fullLower.startsWith(qLower)) {
					score = 450;
				} else if (mLower.includes(qLower) || fullLower.includes(qLower)) {
					score = 250;
				} else if (
					tokens.length > 1 &&
					tokens.every((t) => fullLower.includes(t))
				) {
					score = 200;
				}

				if (score > 0) {
					if (m.b && m.s && !m.d) score += 15;
					if (m.d) score -= 35;
					results.push({
						type: m.k === 'event' ? 'event' : 'member',
						kind: m.k,
						name: `${ifaceName}.${m.n}`,
						interface: ifaceName,
						member: m.n,
						category: entry.c,
						standardTrack: Boolean(m.s),
						deprecated: Boolean(m.d),
						experimental: Boolean(m.e),
						baseline: Boolean(m.b),
						mdnUrl: formatMdnUrl(m.u || `${entry.u}/${m.n}`),
						score,
					});
				}
			}
		}
	}

	results.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
	const sliced = results
		.slice(0, limit)
		.map(({ score: _score, ...rest }) => rest);

	return {
		bcdVersion: catalog.bcdVersion,
		query,
		category: category || null,
		kind,
		baselineOnly,
		totalMatches: results.length,
		returned: sliced.length,
		results: sliced,
	};
}

export function getInterfaceDetails(catalog, params = {}) {
	const requested =
		typeof params.interface === 'string'
			? params.interface
			: typeof params.name === 'string'
				? params.name
				: '';
	if (!requested.trim()) {
		return { error: 'Missing required parameter: interface' };
	}

	const canonical = resolveInterfaceName(catalog, requested);
	if (!canonical) {
		const suggestions = searchCatalog(catalog, {
			query: requested,
			kind: 'interface',
			limit: 5,
		}).results.map((r) => r.name);
		return {
			error: `Interface not found in MDN catalog: ${requested}`,
			suggestions,
		};
	}

	const entry = catalog.interfaces[canonical];
	const includeDeprecated = params.includeDeprecated !== false;
	const includeExperimental = params.includeExperimental !== false;
	const baselineOnly = Boolean(params.baselineOnly);
	const kindFilter =
		typeof params.kind === 'string' && params.kind !== 'all'
			? params.kind
			: null;

	const filtered = entry.m.filter((m) => {
		if (!includeDeprecated && m.d) return false;
		if (!includeExperimental && m.e) return false;
		if (baselineOnly && !m.b) return false;
		if (kindFilter && m.k !== kindFilter) return false;
		return true;
	});

	const members = filtered.map((m) => ({
		name: m.n,
		kind: m.k,
		standardTrack: Boolean(m.s),
		deprecated: Boolean(m.d),
		experimental: Boolean(m.e),
		baseline: Boolean(m.b),
		mdnUrl: formatMdnUrl(m.u || `${entry.u}/${m.n}`),
	}));

	const events = members.filter((m) => m.kind === 'event').map((m) => m.name);
	const staticMembers = members
		.filter((m) => m.kind === 'static')
		.map((m) => m.name);
	const baselineStandardCount = entry.m.filter(
		(m) => m.s && !m.d && !m.e && m.b,
	).length;
	const deprecatedCount = entry.m.filter((m) => m.d).length;

	return {
		bcdVersion: catalog.bcdVersion,
		interface: canonical,
		category: entry.c,
		mdnUrl: formatMdnUrl(entry.u),
		status: {
			standardTrack: Boolean(entry.s),
			deprecated: Boolean(entry.d),
			experimental: Boolean(entry.e),
			baseline: Boolean(entry.b),
		},
		summary: {
			totalMembers: entry.m.length,
			returnedMembers: members.length,
			baselineStandardMembers: baselineStandardCount,
			eventsCount: events.length,
			staticMembersCount: staticMembers.length,
			deprecatedMembersCount: deprecatedCount,
		},
		events,
		staticMembers,
		members,
	};
}
