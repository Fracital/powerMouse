// What a proxied document in a frame reads for prefers-color-scheme, for the
// Sec-CH-Prefers-Color-Scheme of the navigation the controller makes there.
// A host sets a page's light or dark preference as Chrome's own mode is set
// for every tab: with `color-scheme` on the frame element. Chrome 157
// (measured, same-origin and cross-origin, nested too) gives a frame's
// document the used color-scheme of its element when the element's names
// one of light and dark only, and its parent document's preference when it
// is `normal` or names both; a change fires the media query's change event.

const QUERY = '(prefers-color-scheme: dark)';
const WS_RE = /\s/;

function isSchemeWs(s: string, i: number): boolean {
	const c = s.charCodeAt(i);
	if (c === 32 || (c >= 9 && c <= 13)) return true;
	return c > 127 && WS_RE.test(s[i]);
}

/** the preference a document of the frame `element` reads */
export function frameColorScheme(element: Element): 'light' | 'dark' {
	const view =
		element?.ownerDocument?.defaultView ??
		(typeof window !== 'undefined' ? window : null);
	if (!view) return 'light';
	// the frame's own document when this page can read it: an emulated
	// preference (DevTools) moves it as it moves the page's
	try {
		const inner = (element as HTMLIFrameElement).contentWindow;
		if (inner)
			return Reflect.apply(view.matchMedia, inner, [QUERY]).matches
				? 'dark'
				: 'light';
	} catch (error) {
		// another origin's document (the site pool, isolation mode)
	}
	let raw = '';
	try {
		raw = view.getComputedStyle(element)?.colorScheme ?? '';
	} catch (error) {
		// not in a document
	}
	if (raw === 'dark' || raw === 'light') return raw;
	if (raw && raw !== 'normal') {
		let dark = false;
		let light = false;
		let i = 0;
		const len = raw.length;
		while (i < len) {
			while (i < len && isSchemeWs(raw, i)) i++;
			const start = i;
			while (i < len && !isSchemeWs(raw, i)) i++;
			const tokLen = i - start;
			if (
				tokLen === 4 &&
				(raw.charCodeAt(start) | 32) === 100 &&
				(raw.charCodeAt(start + 1) | 32) === 97 &&
				(raw.charCodeAt(start + 2) | 32) === 114 &&
				(raw.charCodeAt(start + 3) | 32) === 107
			) {
				dark = true;
			} else if (
				tokLen === 5 &&
				(raw.charCodeAt(start) | 32) === 108 &&
				(raw.charCodeAt(start + 1) | 32) === 105 &&
				(raw.charCodeAt(start + 2) | 32) === 103 &&
				(raw.charCodeAt(start + 3) | 32) === 104 &&
				(raw.charCodeAt(start + 4) | 32) === 116
			) {
				light = true;
			}
		}
		if (dark !== light) return dark ? 'dark' : 'light';
	}
	try {
		return view.matchMedia(QUERY).matches ? 'dark' : 'light';
	} catch (error) {
		return 'light';
	}
}

/** a preference another window passed on, when it is one */
export function schemeOf(value: unknown): 'light' | 'dark' | undefined {
	return value === 'light' || value === 'dark' ? value : undefined;
}
