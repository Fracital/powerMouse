// What a click on a link that opens a new browsing context does (the Open
// module's listener, ./modules/Open.ts, says when one does), a deferred part
// of the document bundle (./deferredParts.ts) made at a document's first
// such click: only a host that opted in (`config.openTab`) or a sandboxed
// document reaches it, and few clicks of those open a window.
import { mayOpenPopup, popupOpened } from './activation';
import type DocumentClient from './Client';
import type { HeldClicks } from './heldClicks';

/**
 * `link`, clicked (`event`) to open in the browsing context `target` (a
 * new one: a modifier, or a name no frame has), opened as the page's
 * sandbox lets it (`sandboxed`: the document is) or as a host tab
 */
export function linkOpens(
	client: DocumentClient,
	clicks: HeldClicks,
	event: MouseEvent,
	link: Element,
	target: string,
	sandboxed: boolean,
) {
	let url: URL;
	try {
		url = client.encodingParse(link.getAttribute('href')!, client.baseHref);
	} catch (error) {
		// no URL: the click opens nothing, here or in the browser
		return;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
	if (sandboxed) {
		// refused by the browser, as natively
		if (!client.allows('allow-popups')) return;
		if (!client.allows('allow-popups-to-escape-sandbox')) {
			// the link's popup has no opener (a _blank target implies
			// noopener) unless it asks for one; a popup that runs no
			// script keeps it, so a document of it the inject starts
			// afresh still finds the opener's sandbox. Opened without
			// one: a window opened on a URL may already be another
			// origin's when open() returns, which refuses to leave its
			// opener, and a sandboxed document may navigate only a popup
			// it is still the opener of
			let feature: string | undefined;
			if (client.allows('allow-scripts')) {
				const relAttr = link.getAttribute('rel');
				if (relAttr && relAttr.length >= 6) {
					let hasNoreferrer = false;
					let hasNoopener = false;
					let hasOpener = false;
					switch (relAttr) {
						case 'noreferrer':
						case 'noopener noreferrer':
						case 'noreferrer noopener':
							hasNoreferrer = true;
							break;
						case 'noopener':
							hasNoopener = true;
							break;
						case 'opener':
							hasOpener = true;
							break;
						default: {
							const lower = relAttr.toLowerCase();
							let pos = 0;
							const len = lower.length;
							while (pos < len) {
								while (pos < len && lower.charCodeAt(pos) <= 32) pos++;
								if (pos >= len) break;
								let end = pos;
								while (end < len && lower.charCodeAt(end) > 32) end++;
								const tokenLen = end - pos;
								if (tokenLen === 10 && lower.slice(pos, end) === 'noreferrer') {
									hasNoreferrer = true;
									break;
								}
								if (tokenLen === 8 && lower.slice(pos, end) === 'noopener')
									hasNoopener = true;
								else if (tokenLen === 6 && lower.slice(pos, end) === 'opener')
									hasOpener = true;
								pos = end;
							}
							break;
						}
					}
					if (hasNoreferrer) feature = 'noreferrer';
					else if (hasNoopener || (target === '_blank' && !hasOpener))
						feature = 'noopener';
				} else if (target === '_blank') {
					feature = 'noopener';
				}
			}
			const openTarget = target || '_blank';
			clicks.hold(event, () =>
				feature
					? client.global.open(url.href, openTarget, feature)
					: client.global.open(url.href, openTarget),
			);
			return;
		}
		if (!client.config.openTab) return;
	}
	const href = url.href;
	// as the browser's popup blocker decides once the click went
	// through the page: none without a transient activation (a
	// script's click at load opens nothing), one for each
	clicks.hold(event, () => {
		if (mayOpenPopup(client) && client.openInHost(href)) popupOpened(client);
	});
}
