// What the browser makes of cross-origin isolation where engines differ
// (src/isolation.ts IsolationEngine), asked of the browser itself: a worker
// and frames of the controller's document load what the service worker
// answers with the headers in question (src/server/rewrites.ts,
// ISOLATION_PROBE), and what each became says what the browser did with
// them. Measured in Chrome 157, Firefox 157 and WebKitGTK 2.52.4, in a page
// that sends COOP same-origin and COEP require-corp, with the service
// worker's own responses (WebKit checks no embedder policy of a frame's
// document a service worker answered, so no frame can ask about one):
// - a dedicated worker with COEP `credentialless` is isolated where the
//   browser has that policy, and is not where it reads it as none (WebKit);
// - a frame with COEP `require-corp` whose `allow` gives up the
//   `cross-origin-isolated` permission is not isolated where the browser
//   has the permission (Chrome), and is isolated where it isolates every
//   frame of an isolated page (Firefox, WebKit);
// - a frame with a Document-Isolation-Policy is in an agent cluster of its
//   own where the browser has the policy (Chrome: its document is out of
//   reach, and it says it is isolated in a message), and an ordinary frame
//   elsewhere.
// - a data: frame's child, which its document made (an about:blank of the
//   data: document's opaque origin), navigated to about:blank by this
//   document, is reachable from here where the browser gives such a
//   document the origin of the page that navigated it (Chrome, Firefox),
//   and stays out of reach where it keeps the parent's (WebKit), as with a
//   parent of any other origin; decided at the child's second load, some
//   30 ms on (measured in Chrome 157, Firefox 160 and WebKitGTK 2.52.4,
//   with and without COEP require-corp).
// The first two say something only in a page that is isolated; the service
// worker asks them only of one (Rewriter.isolationEngine).
import { ISOLATION_PROBE, type IsolationEngine } from '../isolation';

/** how long one frame may take to say anything; then the browser could not be asked */
const PROBE_MS = 5000;
const ISOLATION_PROBE_TRUE = `${ISOLATION_PROBE}true`;
const SKIP = Promise.resolve('skip' as const);

/**
 * What a probe frame became: whether its document is isolated, `refused`
 * when the browser loaded something else in its place, or null when it did
 * not load in time. `apart`: its document is out of this one's reach and
 * said so in a message.
 */
type Probed = { isolated: boolean; apart: boolean } | 'refused' | null;

/** whether the probe worker (`c`) is isolated; null when it did not say in time */
function probeWorker(directory: string): Promise<boolean | null> {
	return new Promise((resolve) => {
		let settled = false;
		let worker: Worker | undefined;
		const timer = setTimeout(() => done(null), PROBE_MS);
		function done(isolated: boolean | null) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (worker) {
				worker.onmessage = null;
				worker.onerror = null;
				worker.onmessageerror = null;
				try {
					worker.terminate();
				} catch {
					// worker already terminated
				}
				worker = undefined;
			}
			resolve(isolated);
		}
		try {
			worker = new Worker(`${directory}${ISOLATION_PROBE}/c`);
		} catch (error) {
			done(null);
			return;
		}
		worker.onmessage = (event) => done(event.data === true);
		worker.onerror = () => done(null);
		worker.onmessageerror = () => done(null);
	});
}

function probeFrame(directory: string, kind: 'p' | 'd'): Promise<Probed> {
	return new Promise((resolve) => {
		const frame = document.createElement('iframe');
		frame.allow = "cross-origin-isolated 'none'";
		frame.hidden = true;
		frame.style.display = 'none';
		let settled = false;
		const timer = setTimeout(() => done(null), PROBE_MS);
		const heard = (event: MessageEvent) => {
			if (
				event.source !== frame.contentWindow ||
				typeof event.data !== 'string' ||
				!event.data.startsWith(ISOLATION_PROBE)
			)
				return;
			let own: Document | null = null;
			try {
				own = frame.contentDocument;
			} catch (error) {
				// out of reach
			}
			// a document of this one's agent cluster is read at its load
			if (own) return;
			done({
				isolated: event.data === ISOLATION_PROBE_TRUE,
				apart: true,
			});
		};
		const onLoad = () => {
			let own: Document | null = null;
			try {
				own = frame.contentDocument;
			} catch (error) {
				// out of reach: its message says what it is
			}
			if (own?.title === ISOLATION_PROBE)
				done({
					isolated: frame.contentWindow?.crossOriginIsolated === true,
					apart: false,
				});
			// an error page in its place; a document apart says so in its
			// message, which may come after its load
			else if (own || kind === 'p') done('refused');
		};
		function done(probed: Probed) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			removeEventListener('message', heard);
			frame.removeEventListener('load', onLoad);
			frame.remove();
			resolve(probed);
		}
		addEventListener('message', heard);
		frame.addEventListener('load', onLoad);
		frame.src = `${directory}${ISOLATION_PROBE}/${kind}`;
		try {
			const mount = document.body ?? document.documentElement;
			if (!mount) {
				done(null);
				return;
			}
			mount.append(frame);
		} catch {
			done(null);
		}
	});
}

/** the data: document of probeBlank: a child frame, whose every load it tells its parent of */
const BLANK_PROBE = `data:text/html,${encodeURIComponent(
	`<!doctype html><body><script>const c = document.createElement('iframe'); let n = 0; c.onload = () => parent.postMessage({ ${JSON.stringify(ISOLATION_PROBE)}: ++n }, '*'); document.body.append(c);</script>`,
)}`;

/** whether an about:blank this document navigates a frame of another origin's to is of this document's origin; null when it did not tell in time */
function probeBlank(): Promise<boolean | null> {
	return new Promise((resolve) => {
		const frame = document.createElement('iframe');
		frame.hidden = true;
		frame.style.display = 'none';
		let settled = false;
		const timer = setTimeout(() => done(null), PROBE_MS);
		const heard = (event: MessageEvent) => {
			const loads =
				event.source === frame.contentWindow
					? (event.data as Record<string, unknown> | null)?.[ISOLATION_PROBE]
					: undefined;
			if (typeof loads !== 'number') return;
			const child = frame.contentWindow?.frames[0];
			if (!child) return done(null);
			if (loads === 1) {
				try {
					child.location.href = 'about:blank';
				} catch {
					return done(false);
				}
				return;
			}
			try {
				return done(!!child.document);
			} catch (error) {
				return done(false);
			}
		};
		function done(answer: boolean | null) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			removeEventListener('message', heard);
			frame.remove();
			resolve(answer);
		}
		addEventListener('message', heard);
		frame.src = BLANK_PROBE;
		try {
			const mount = document.body ?? document.documentElement;
			if (!mount) {
				done(null);
				return;
			}
			mount.append(frame);
		} catch {
			done(null);
		}
	});
}

/**
 * What this browser makes of cross-origin isolation, by frames of this
 * document under `directory` (the controller's address); null when it could
 * not tell. In a document that is not isolated only the
 * Document-Isolation-Policy is asked about (the rest is Chrome's, and moot
 * there).
 */
export async function probeIsolation(
	directory: string,
): Promise<IsolationEngine | null> {
	const isolated = globalThis.crossOriginIsolated === true;
	const [credentialless, permission, dip, blank] = await Promise.all([
		isolated ? probeWorker(directory) : SKIP,
		isolated ? probeFrame(directory, 'p') : SKIP,
		probeFrame(directory, 'd'),
		probeBlank(),
	]);
	if (
		blank === null ||
		credentialless === null ||
		permission === null ||
		permission === 'refused' ||
		dip === null ||
		dip === 'refused'
	)
		return null;
	return {
		credentialless: credentialless !== false,
		permission: permission === 'skip' || !permission.isolated,
		dip: dip.apart && dip.isolated,
		blank,
	};
}
