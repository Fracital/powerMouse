import type { MediaVerdict } from '../transport/messages';

/** how long Chrome may take over a request the frame's policy refuses */
const VERDICT_MS = 4000;

/** the verdict before, settled: they are made one at a time */
let last: Promise<void> = Promise.resolve();

const ignore = () => {};

function stopTracks(stream: MediaStream | null): void {
	if (!stream) return;
	const tracks = stream.getTracks();
	for (let i = 0; i < tracks.length; i++) {
		try {
			tracks[i].stop();
		} catch {
			// track already stopped
		}
	}
}

/**
 * What Chrome answers `getUserMedia(constraints)` before it looks at the
 * permissions policy or the permission (docs/permissions.md). Chrome
 * settles a request in that order: malformed constraints (TypeError), the
 * devices and the constraints against them (NotFoundError,
 * OverconstrainedError), the policy, the permission. A proxied page's
 * policy and permission are STomp's to answer, and its refusal must come
 * after the same checks, which only the browser can make; calling the
 * page's own `getUserMedia` to learn them could prompt the user or open the
 * device.
 *
 * So the request is made in a frame of this document (the proxy origin, as
 * the page is: device ids are an origin's) whose `allow` turns the camera
 * and the microphone off. Chrome gets as far as the policy there and no
 * further: NotAllowedError says everything before it passed, anything else
 * is the answer the page would get first. It cannot prompt, and no device
 * opens. Null: no verdict (no frame, no answer in time).
 *
 * One request at a time: the frame is in the host's document for as long
 * as Chrome takes (it never answers a frame that left its document), and a
 * page that asks a thousand times at once must not put a thousand there.
 */
export function mediaVerdict(
	constraints: unknown,
): Promise<MediaVerdict | null> {
	const verdict = last.then(() => verdictOf(constraints));
	last = verdict.then(ignore, ignore);
	return verdict;
}

async function verdictOf(constraints: unknown): Promise<MediaVerdict | null> {
	const frame = document.createElement('iframe');
	frame.setAttribute('allow', "camera 'none'; microphone 'none'");
	frame.hidden = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		// A host's own headers never leave the page waiting on VERDICT_MS:
		// Chrome makes this frame and answers in it at once under a
		// Content-Security-Policy (frame-src, child-src and default-src
		// apply to no about:blank frame), a sandbox that keeps the origin,
		// a Permissions-Policy that turns the devices off and an embedder
		// policy (measured, docs/permissions.md). A frame that cannot be
		// asked (a document sandboxed out of its origin is another origin
		// than its own frame) throws when it is read: no verdict, and no
		// wait
		let request: Promise<MediaStream>;
		try {
			document.documentElement.appendChild(frame);
			// Firefox has no document.featurePolicy and ignores iframe allow=
			// deny for about:blank here, so probing would open mic/camera
			// hardware or hang for VERDICT_MS instead of returning a policy
			// refusal immediately
			const doc = frame.contentDocument as
				(Document & { featurePolicy?: unknown }) | null;
			if (!doc?.featurePolicy) return null;
			const media = frame.contentWindow?.navigator.mediaDevices;
			if (!media) return null;
			request = media.getUserMedia(constraints as MediaStreamConstraints);
		} catch (error) {
			return null;
		}
		let timedOut = false;
		request.then((late) => {
			if (timedOut) stopTracks(late);
		}, ignore);
		const stream = await Promise.race([
			request,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => {
					timedOut = true;
					resolve(null);
				}, VERDICT_MS);
			}),
		]);
		// the frame's policy refuses both: a stream is not an answer
		stopTracks(stream);
		return null;
	} catch (error) {
		if (!error || typeof error !== 'object') return null;
		const {
			name,
			message: rawMessage,
			constraint,
		} = error as {
			name?: unknown;
			message?: unknown;
			constraint?: unknown;
		};
		if (typeof name !== 'string') return null;
		const message = typeof rawMessage === 'string' ? rawMessage : '';
		return typeof constraint === 'string'
			? { name, message, constraint }
			: { name, message };
	} finally {
		clearTimeout(timer);
		frame.remove();
	}
}
