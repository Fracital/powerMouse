// The host's browser window as a proxied page sees it. A page the host
// frames is a top-level page to itself, so its window is the browser's
// window less what the host's own UI takes around the frame: its outer size
// is its viewport plus the browser's UI (outerWidth - innerWidth of the
// host's page, a few pixels wide and a toolbar tall in a normal window,
// nothing in a fullscreen or headless one), and its screen position is the
// browser window's moved by where the frame is in the host's viewport, so a
// mouse event's screenX - clientX is that position plus the browser's UI as
// natively. Read the browser window's outer size in the frame instead (any
// frame reads the top-level window's) and the host's bars are browser UI:
// the demo's two 48 px bars made outerHeight - innerHeight about 200 in a
// normal window, which Discord takes for its devtools docked and logs out.
//
// Measured here, in the host's page, and kept on the hub's window and on
// each slot's agent window (HOST_GEOMETRY), where a proxied document of
// their origin reads it whenever its page asks
// (src/inject/dom/hostGeometry.ts). Measured again on every change of the
// host's viewport or of a frame's size.
import { HOST_GEOMETRY, type HostGeometry } from '../config';

const RESOLVED: Promise<void> = Promise.resolve();
const ignore = () => {};
const ZERO_CHROME = [0, 0] as const;

function safeNumber(value: unknown): number {
	return typeof value === 'number' && isFinite(value) ? value : 0;
}

function sameGeometry(a: HostGeometry, b: HostGeometry): boolean {
	if (a.chrome[0] !== b.chrome[0] || a.chrome[1] !== b.chrome[1]) return false;
	const aFrames = a.frames;
	const bFrames = b.frames;
	const len = aFrames.length;
	if (len !== bFrames.length) return false;
	for (let i = 0; i < len; i++) {
		const af = aFrames[i];
		const bf = bFrames[i];
		if (af === bf) continue;
		if (
			!af ||
			!bf ||
			af[0] !== bf[0] ||
			af[1] !== bf[1] ||
			af[2] !== bf[2] ||
			af[3] !== bf[3]
		)
			return false;
	}
	return true;
}

/** the geometry of `elements`, frames of this page (the real top) */
export function measureGeometry(
	elements: Iterable<HTMLIFrameElement>,
): HostGeometry {
	const width = window.innerWidth;
	const height = window.innerHeight;
	const frames: (readonly [number, number, number, number] | null)[] = [];
	// a page in a frame of another page: its frames' documents read their
	// real top's frames, which this page cannot measure
	const frameCount = window.length;
	if (window.top === window && frameCount > 0) {
		let byWindow: Map<Window, number> | undefined;
		for (const element of elements) {
			const win = element.contentWindow;
			if (!win || !element.isConnected) continue;
			let index: number;
			if (frameCount === 1) {
				if (window[0] !== win) continue;
				index = 0;
			} else {
				if (!byWindow) {
					byWindow = new Map();
					for (let i = 0; i < frameCount; i++) {
						const child = window[i];
						if (!byWindow.has(child)) byWindow.set(child, i);
					}
				}
				const found = byWindow.get(win);
				if (found === undefined) continue;
				index = found;
			}
			// the frame's viewport is its content box
			const rect = element.getBoundingClientRect();
			const style = getComputedStyle(element);
			const px = (value: string): number => {
				const n = parseFloat(value);
				return Number.isFinite(n) ? n : 0;
			};
			const left = px(style.paddingLeft);
			const top = px(style.paddingTop);
			const right = px(style.paddingRight);
			const bottom = px(style.paddingBottom);
			while (frames.length < index) frames.push(null);
			frames[index] = [
				Math.round(rect.left + element.clientLeft + left),
				Math.round(rect.top + element.clientTop + top),
				Math.max(0, Math.round(width - (element.clientWidth - left - right))),
				Math.max(0, Math.round(height - (element.clientHeight - top - bottom))),
			];
		}
	}
	return {
		chrome: [
			Math.max(0, Math.round(window.outerWidth - width)),
			Math.max(0, Math.round(window.outerHeight - height)),
		],
		frames,
	};
}

/** keep `geometry` on `target` (HOST_GEOMETRY), frozen, for the documents of its origin */
export function shareGeometry(target: Window, geometry: HostGeometry) {
	const rawFrames = Array.isArray(geometry?.frames)
		? geometry.frames
		: undefined;
	const chrome = Array.isArray(geometry?.chrome)
		? geometry.chrome
		: ZERO_CHROME;
	const count = rawFrames ? rawFrames.length : 0;
	const frames = new Array<readonly [number, number, number, number] | null>(
		count,
	);
	if (rawFrames)
		for (let i = 0; i < count; i++) {
			const frame = rawFrames[i];
			frames[i] =
				Array.isArray(frame) && frame.length === 4
					? Object.freeze([
							safeNumber(frame[0]),
							safeNumber(frame[1]),
							safeNumber(frame[2]),
							safeNumber(frame[3]),
						] as const)
					: null;
		}
	Reflect.defineProperty(target, HOST_GEOMETRY, {
		value: Object.freeze({
			chrome: Object.freeze([
				safeNumber(chrome[0]),
				safeNumber(chrome[1]),
			] as const),
			frames: Object.freeze(frames),
		}),
		configurable: true,
	});
}

/** what `target` holds (HOST_GEOMETRY), if anything */
export function sharedGeometry(target: Window): HostGeometry | undefined {
	return Reflect.getOwnPropertyDescriptor(target, HOST_GEOMETRY)?.value as
		HostGeometry | undefined;
}

/**
 * Measures a controller's frames whenever the host's viewport or one of
 * them changes size (a resize, a fullscreen change, the host's layout) and
 * hands each new geometry to `deliver`
 */
export class GeometryWatch {
	#last: HostGeometry | null = null;
	#delivered: Promise<void> = RESOLVED;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#observer: ResizeObserver | null = null;
	#onSchedule = () => this.#schedule();
	#onTick = () => {
		this.#timer = undefined;
		void this.update();
	};
	constructor(
		private elements: () => Iterable<HTMLIFrameElement>,
		private deliver: (geometry: HostGeometry) => unknown,
	) {}
	/** measure `element` too, from now on */
	observe(element: HTMLIFrameElement) {
		if (!this.#observer) {
			if (typeof ResizeObserver !== 'function') return;
			this.#observer = new ResizeObserver(this.#onSchedule);
			window.addEventListener('resize', this.#onSchedule);
			document.addEventListener('fullscreenchange', this.#onSchedule);
		}
		this.#observer.observe(element);
		this.#schedule();
	}
	#schedule() {
		if (this.#timer !== undefined) return;
		this.#timer = setTimeout(this.#onTick, 0);
	}
	/** measure now; settles once a changed geometry was delivered */
	update(): Promise<void> {
		let geometry: HostGeometry;
		try {
			geometry = measureGeometry(this.elements());
		} catch (error) {
			return this.#delivered;
		}
		if (this.#last !== null && sameGeometry(this.#last, geometry))
			return this.#delivered;
		this.#last = geometry;
		let delivered: unknown;
		try {
			delivered = this.deliver(geometry);
		} catch (error) {
			// nowhere to keep it: the documents read the browser's own
		}
		this.#delivered =
			delivered !== null &&
			(typeof delivered === 'object' || typeof delivered === 'function') &&
			typeof (delivered as PromiseLike<unknown>).then === 'function'
				? Promise.resolve(delivered).then(ignore, ignore)
				: RESOLVED;
		return this.#delivered;
	}
}
