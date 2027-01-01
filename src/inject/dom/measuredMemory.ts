// What performance.measureUserAgentSpecificMemory() answers a proxied page
// with, a deferred part of the document bundle (./deferredParts.ts), made at
// a page's first call (./modules/Isolation.ts installs the wrapper where the
// host's page is isolated): the browser's result with the page's own URLs,
// its frames' `src` as the page wrote them, and nothing of what is not the
// page's (the host's page, the controller's frame, the proxy's own workers),
// whose parts leave the breakdown and their bytes the total.
import { fastCanonicalOrigin } from '../../urlShape';
import { scopePrefix, unrouteURL } from '../modules/Unroute';
import type DocumentClient from './Client';
import { nativeQuery } from './longEntryNatives';
import { nativeElement } from './modules/DOMHooks';
import { markerPrefix } from './modules/MutationObserver';

const FRAME_SELECTOR: [string] = ['iframe,frame,object,embed'];
const SRC_ARG: [string] = ['src'];
const DATA_ARG: [string] = ['data'];
const ID_ARG: [string] = ['id'];

/** the result `measured` with only what is the page's, its URLs the page's */
export function measuredMemory(
	client: DocumentClient,
): (measured: unknown) => unknown {
	const scope = scopePrefix(client);
	const origin = fastCanonicalOrigin(scope) ?? new URL(scope).origin;
	let docs: Document[] | null = null;
	let prefix = '';
	/**
	 * The documents a frame element the browser names can be in: this
	 * document's (its frames' elements) and its parents' up to the proxied
	 * top, since a frame's own window is named by its element, which is in
	 * its parent's document. The host's page ends it.
	 */
	const documents = (): Document[] => {
		const found: Document[] = [];
		let current: DocumentClient | null = client;
		for (let depth = 0; current && depth < 64; depth++) {
			found.push(current.global.document);
			try {
				const parent: unknown = current.parent;
				if (parent === current.global) break;
				const next: unknown = (parent as Record<string, unknown>)[
					client.names.client
				];
				current =
					typeof next === 'object' && next !== null
						? (next as DocumentClient)
						: null;
			} catch (error) {
				// a parent of another origin (the host's page in isolation mode)
				break;
			}
		}
		return found;
	};
	/** the `src` the page gave the frame whose element has `routed` */
	const written = (id: unknown, routed: string): string => {
		try {
			const list = (docs ??= documents());
			for (let d = 0; d < list.length; d++) {
				const elements = Reflect.apply(
					nativeQuery!,
					list[d],
					FRAME_SELECTOR,
				) as ArrayLike<Element>;
				for (let e = 0; e < elements.length; e++) {
					const element = elements[e];
					const isObject = element.localName === 'object';
					if (
						(Reflect.apply(
							nativeElement.getAttribute,
							element,
							isObject ? DATA_ARG : SRC_ARG,
						) as string | null) !== routed ||
						((Reflect.apply(nativeElement.getAttribute, element, ID_ARG) as
							string | null) ?? '') !== id
					)
						continue;
					const marked = Reflect.apply(nativeElement.getAttribute, element, [
						`${markerPrefix()}${isObject ? 'data' : 'src'}`,
					]) as string | null;
					if (marked !== null) return marked;
				}
			}
		} catch (error) {
			// no document to look in: the route's URL
		}
		return unrouteURL(client, routed) ?? routed;
	};
	/** whether a place the browser named is the page's; its URLs made the page's */
	const pages = (where: Record<string, any>): boolean => {
		const container = where.container as
			{ id?: unknown; src?: unknown } | null | undefined;
		if (container && typeof container.src === 'string' && container.src)
			container.src = written(container.id, container.src);
		if (where.scope === 'cross-origin-aggregated')
			// (what is around the page, not in it: the host, in another origin)
			return !!container;
		if (typeof where.url !== 'string' || !where.url.startsWith(origin))
			return true;
		const real = where.url.startsWith(prefix)
			? unrouteURL(client, where.url)
			: null;
		if (real === null) return false;
		where.url = real;
		return true;
	};
	const own = (measured: unknown) => {
		prefix = scopePrefix(client);
		try {
			const result = measured as {
				bytes: number;
				breakdown: { bytes: number; attribution: Record<string, any>[] }[];
			};
			for (let index = result.breakdown.length - 1; index >= 0; index--) {
				const part = result.breakdown[index];
				if (!part.attribution.length) continue;
				const kept = part.attribution.filter(pages);
				if (kept.length === part.attribution.length) continue;
				if (!kept.length) {
					result.bytes -= part.bytes;
					result.breakdown.splice(index, 1);
				} else part.attribution.splice(0, part.attribution.length, ...kept);
			}
		} catch (error) {
			// not the shape this knows: as the browser gave it
		} finally {
			docs = null;
		}
		return measured;
	};
	return own;
}
