// The Accept-Language header Chrome sends, from the user's language list
// (navigator.languages, which a service worker and a page read alike): the
// first language as it is, each next one with a weight 0.1 lower, never
// below 0.1, and a regional language followed by its base language when
// the list does not name that (["en-US"] goes as "en-US,en;q=0.9"). The
// network stack adds the header after the service worker, so a request the
// worker sees never carries it.
const WEIGHTS = [
	'',
	';q=0.9',
	';q=0.8',
	';q=0.7',
	';q=0.6',
	';q=0.5',
	';q=0.4',
	';q=0.3',
	';q=0.2',
	';q=0.1',
];

let lastFrozen: readonly string[] | undefined;
let lastFrozenResult: string | null = null;

export function acceptLanguage(
	languages: readonly string[] | undefined,
): string | null {
	if (!languages || !languages.length) return null;
	if (languages === lastFrozen) return lastFrozenResult;
	const list: string[] = [];
	for (let i = 0; i < languages.length; i++) {
		const language = languages[i];
		if (typeof language !== 'string' || !language || list.includes(language))
			continue;
		list.push(language);
		const dash = language.indexOf('-');
		if (dash > 0) {
			const base = language.slice(0, dash);
			if (!languages.includes(base) && !list.includes(base)) list.push(base);
		}
	}
	let out: string | null = null;
	if (list.length) {
		out = list[0];
		for (let i = 1; i < list.length; i++)
			out += ',' + list[i] + WEIGHTS[i < 9 ? i : 9];
	}
	if (Object.isFrozen(languages)) {
		lastFrozen = languages;
		lastFrozenResult = out;
	}
	return out;
}
