import {
	mixedContentVerdict,
	noticeNamesTop,
	restrictsMixedContent,
	type MixedContentNotice,
	type MixedContentVerdict,
} from '../../mixedContent';
import { MIXED_CONTENT_NOTICE } from '../../transport/messages';
import Client from '../Client';
import { mixedContentParts } from '../mixedContentParts';
import Module from '../Module';

/**
 * Mixed content (src/mixedContent.ts) for the requests no service worker
 * sees, a WebSocket and a beacon's answer, and the console: the worker
 * decides every other request and sends its notices here, written in
 * Chrome's words. Chrome names the page the content is mixed in: the
 * proxied top when it is https, for a block; the document itself for an
 * upgrade.
 */
export default class MixedContentModule extends Module<Client> {
	#error?: (...args: unknown[]) => void;
	#warn?: (...args: unknown[]) => void;
	apply() {
		// the console as it is before the page runs: a page that replaces
		// console.error does not see the browser's own messages either
		const console = this.client.global.console;
		if (console) {
			this.#error = console.error;
			this.#warn = console.warn;
		}
		this.client.onServiceWorkerMessage((data) => {
			if (typeof data !== 'object' || data === null) return;
			const notices = (data as Record<string, unknown>)[MIXED_CONTENT_NOTICE];
			if (Array.isArray(notices)) this.report(notices);
		});
	}
	/** the URL the page knows itself by (about:srcdoc for a srcdoc document) */
	#ownURL(): string {
		const client = this.client;
		if (client.isDOM)
			try {
				const document = (client.global as { document?: Document }).document;
				if (document) return String(document.URL);
			} catch (error) {
				// a document that went away: its client's URL
			}
		return client.url.toString();
	}
	/** the URL of the outermost proxied document above this one, when this is a nested document */
	#topURL(): string | null {
		const moduleClient = this.client;
		const top = (moduleClient as { proxiedTop?: typeof globalThis }).proxiedTop;
		if (!top || top === moduleClient.global) return null;
		try {
			const client = (top as Record<string, unknown>)[
				moduleClient.names.client
			] as Client | undefined;
			return client ? client.url.toString() : null;
		} catch (error) {
			return null;
		}
	}
	/** what Chrome does with a request of this context that no worker sees */
	verdict(url: URL, destination: string, type?: string): MixedContentVerdict {
		return mixedContentVerdict({
			url,
			destination,
			type,
			context: this.client.url.url,
			top: this.#topURL(),
			upgradeInsecure: this.client.upgradeInsecureRequests,
		});
	}
	/** print notices as Chrome would, naming the page it would */
	report(notices: MixedContentNotice[]) {
		const error = this.#error;
		const warn = this.#warn;
		if (!notices.length || !error || !warn) return;
		const globalConsole = this.client.global.console;
		let noticeText:
			ReturnType<NonNullable<typeof mixedContentParts.noticeText>> | undefined;
		let topPage: string | null | undefined;
		let own: string | undefined;
		for (const notice of notices) {
			if (typeof notice !== 'object' || notice === null) continue;
			// (a document's text is a deferred part: without it, no line)
			if (!noticeText) {
				try {
					noticeText = mixedContentParts.noticeText!();
				} catch {
					return;
				}
			}
			let page: string;
			if (noticeNamesTop(notice)) {
				if (topPage === undefined) {
					const top = this.#topURL();
					topPage = top && restrictsMixedContent(top) ? top : null;
				}
				page = topPage ?? (own ??= this.#ownURL());
			} else {
				page = own ??= this.#ownURL();
			}
			const { level, text } = noticeText(notice, page);
			Reflect.apply(level === 'error' ? error : warn, globalConsole, [text]);
		}
	}
}
