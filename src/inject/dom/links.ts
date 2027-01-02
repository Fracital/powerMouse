import { LazyWeakMap } from '../ownCollections';

// What a click activates and where a document's links and forms go by
// default, as the hooks read them: by the page's own attributes (the
// hooked getAttribute answers with what the page wrote).

const captureLinks = new LazyWeakMap<
	Event,
	HTMLAnchorElement | HTMLAreaElement | null
>();

/**
 * the link (an `a` or `area` with an href, and with the attribute `also`
 * when it is given) on `event`'s path, nearest first, if any
 */
export const clickedLink = (
	global: typeof globalThis,
	event: Event,
	also?: string,
): HTMLAnchorElement | HTMLAreaElement | undefined => {
	const capture = event.eventPhase === 1;
	if (capture) {
		const hit = captureLinks.get(event);
		if (hit === null) return undefined;
		if (hit !== undefined && (!also || hit.hasAttribute(also))) return hit;
	}
	const path = event.composedPath();
	let first: HTMLAnchorElement | HTMLAreaElement | null = null;
	for (let i = 0; i < path.length; i++) {
		const node = path[i];
		if (
			node instanceof global.Element &&
			(node.nodeName === 'A' || node.nodeName === 'AREA') &&
			node.hasAttribute('href')
		) {
			const link = node as HTMLAnchorElement | HTMLAreaElement;
			first ??= link;
			if (!also || link.hasAttribute(also)) {
				if (capture) captureLinks.set(event, first);
				return link;
			}
		}
	}
	if (capture) captureLinks.set(event, first);
	return undefined;
};

/** the target `document`'s base element gives its links and forms, '' for none */
export const baseTarget = (document: Document): string =>
	document.querySelector('base[target]')?.getAttribute('target') ?? '';

/** targets that navigate a document's own frame or an ancestor of it */
export const SAME_FRAME = ['', '_self', '_top', '_parent', '_unfencedtop'];

/** whether `raw` names a document's own frame or an ancestor of it (ASCII case-insensitive) */
export const isSameFrame = (raw: string): boolean => {
	if (raw === '') return true;
	const len = raw.length;
	if (
		(len !== 4 && len !== 5 && len !== 7 && len !== 12) ||
		raw.charCodeAt(0) !== 95
	)
		return false;
	if (
		raw === '_self' ||
		raw === '_top' ||
		raw === '_parent' ||
		raw === '_unfencedtop'
	)
		return true;
	const lower = raw.toLowerCase();
	return (
		lower === '_self' ||
		lower === '_top' ||
		lower === '_parent' ||
		lower === '_unfencedtop'
	);
};
