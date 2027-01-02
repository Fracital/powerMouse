// A media session's artwork as the MediaSession module routes it and reads
// it back (./modules/MediaSession.ts says why), a deferred part of the
// document bundle (./deferredParts.ts) made at a document's first artwork:
// few pages set a media session's metadata, and fewer of their frames.
import { routeBinary } from '../../routeURL';
import StompURL from '../../StompURL';
import { unrouteURL } from '../modules/Unroute';
import type DocumentClient from './Client';

export type ArtworkImage = { src?: unknown; sizes?: unknown; type?: unknown };

/** an image list with each web URL routed, resolved against the page */
export function routedArtwork(
	client: DocumentClient,
	artwork: unknown,
): unknown {
	if (artwork === null || typeof artwork !== 'object') return artwork;
	if (!(Symbol.iterator in artwork)) return artwork;
	const out: ArtworkImage[] = [];
	let base: string | undefined;
	for (const image of artwork as Iterable<ArtworkImage>) {
		if (image === null || typeof image !== 'object') {
			out.push(image);
			continue;
		}
		const rawSrc = image.src;
		let url: URL;
		try {
			url = new URL(String(rawSrc), (base ??= client.baseHref));
		} catch (error) {
			// the native constructor throws its own TypeError
			out.push(image);
			continue;
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			out.push(image);
			continue;
		}
		const copy: Record<string, unknown> = {};
		for (const key of Object.keys(image)) {
			if (key !== 'src') copy[key] = (image as Record<string, unknown>)[key];
		}
		copy.src = routeBinary(StompURL.from(url, client.url));
		out.push(copy);
	}
	return out;
}

/** the page's view of the browser's frozen artwork `list`: its URLs the page's */
export function artworkView(
	client: DocumentClient,
	list: readonly ArtworkImage[],
): readonly ArtworkImage[] {
	const out: ArtworkImage[] = [];
	for (let i = 0; i < list.length; i++) {
		const image = list[i];
		out.push(
			Object.freeze({
				...image,
				src:
					typeof image.src === 'string'
						? (unrouteURL(client, image.src) ?? image.src)
						: image.src,
			}),
		);
	}
	return Object.freeze(out);
}
