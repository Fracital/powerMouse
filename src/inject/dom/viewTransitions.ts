// What document.startViewTransition() does in a frame past its hook
// (./modules/ViewTransition.ts says why a transition is skipped there), a
// deferred part of the document bundle (./deferredParts.ts), made at a
// page's first call: few pages start a transition, and fewer in a frame.

type Update = (...args: unknown[]) => unknown;

const EMPTY: [] = [];
const VIEW_TRANSITION_NAME: [string] = ['view-transition-name'];
const OVERFLOW_X: [string] = ['overflow-x'];
const OVERFLOW_Y: [string] = ['overflow-y'];

/** the browser's own functions the call reads with, taken before any page script */
export interface TransitionNatives {
	defaultViewGet: () => unknown;
	documentElementGet: () => unknown;
	bodyGet: () => unknown;
	getComputedStyle: typeof getComputedStyle;
	getPropertyValue: CSSStyleDeclaration['getPropertyValue'];
	NativePromise: PromiseConstructor;
	promiseResolve: PromiseConstructor['resolve'];
	promiseThen: Promise<unknown>['then'];
	/** whether `view` is a frame's window (no top to compare: true) */
	inFrame: (view: typeof globalThis) => boolean;
	/** the browser's skipTransition() of `transition` */
	skip: (transition: unknown) => unknown;
}

/** the hooked startViewTransition()'s call: `target` the browser's, on `that` with `args` */
export function viewTransitionCall(
	natives: TransitionNatives,
): (target: Function, that: Document, args: unknown[]) => unknown {
	const {
		defaultViewGet,
		documentElementGet,
		bodyGet,
		getComputedStyle,
		getPropertyValue,
		NativePromise,
		promiseResolve,
		promiseThen,
		inFrame,
		skip,
	} = natives;
	// whether a transition on `document` now could crash the renderer
	const hazard = (document: Document) => {
		const view = Reflect.apply(defaultViewGet, document, EMPTY) as
			typeof globalThis | null;
		if (!view || !inFrame(view)) return false;
		const root = Reflect.apply(
			documentElementGet,
			document,
			EMPTY,
		) as Element | null;
		if (!root) return false;
		const rootStyle = Reflect.apply(getComputedStyle, view, [root]);
		// a root that is not captured does not crash
		if (
			Reflect.apply(getPropertyValue, rootStyle, VIEW_TRANSITION_NAME) ===
			'none'
		)
			return false;
		const ox = Reflect.apply(getPropertyValue, rootStyle, OVERFLOW_X);
		if (ox === 'scroll') return true;
		const oy = Reflect.apply(getPropertyValue, rootStyle, OVERFLOW_Y);
		if (oy === 'scroll') return true;
		// the body's overflow is the viewport's when the root's is visible
		if (ox !== 'visible' || oy !== 'visible') return false;
		const body = Reflect.apply(bodyGet, document, EMPTY) as Element | null;
		if (!body) return false;
		const bodyStyle = Reflect.apply(getComputedStyle, view, [body]);
		return (
			Reflect.apply(getPropertyValue, bodyStyle, OVERFLOW_X) === 'scroll' ||
			Reflect.apply(getPropertyValue, bodyStyle, OVERFLOW_Y) === 'scroll'
		);
	};
	return (target, that, args) => {
		// set once the browser has made it; the update callback runs later
		let transition: unknown = undefined;
		const check = () => {
			try {
				if (transition && hazard(that)) skip(transition);
			} catch (error) {
				// not a document the checks understand: leave it be
			}
		};
		// the new state is captured once the update callback is done
		const wrap = (update: unknown) =>
			typeof update === 'function'
				? function (this: unknown, ...a: unknown[]) {
						const result = Reflect.apply(update as Update, this, a);
						return Reflect.apply(
							promiseThen,
							Reflect.apply(promiseResolve, NativePromise, [result]),
							[
								(value: unknown) => {
									check();
									return value;
								},
							],
						);
					}
				: update;
		let next = args;
		if (typeof args[0] === 'function') {
			next = [...args];
			next[0] = wrap(args[0]);
		} else if (args[0] !== null && typeof args[0] === 'object') {
			// each member read once, in the browser's (dictionary) order
			const options = args[0] as { types?: unknown; update?: unknown };
			const types = options.types;
			const update = options.update;
			next = [...args];
			next[0] =
				types === undefined
					? { update: wrap(update) }
					: { types, update: wrap(update) };
		}
		transition = Reflect.apply(target, that, next);
		check();
		return transition;
	};
}
