// Cross-Origin-Opener-Policy between proxied pages. The browser cannot
// apply a page's own policy: every proxied site is one origin to it, and
// a proxied page is a frame of the host's tab or a popup of it. So the
// worker decides, as Chrome does (the HTML standard's "check if COOP
// values require a browsing context group switch", measured in Chrome 157
// by the coop suite), whether a top-level navigation leaves its browsing
// context group, and makes the browser do it with a real policy of its
// own on the document it serves: one that differs from the window's
// current one switches, the same one keeps the group. What the browser
// does then is what a page natively sees: the opener's window of the
// popup reads closed and takes no message, the popup has no opener and
// its name is gone.

import { fastCanonicalHost } from './urlShape';

/** a navigation's side as the documents told it (NavigationHintMessage `coop`) */
export type OpenerFacts = [
	/** the window shows its initial about:blank (a popup's first navigation) */
	initial: boolean,
	/** the policy of the active document (an initial about:blank: its creator's top's) */
	policy: string,
	/** the active document's origin (an initial about:blank: its creator's) */
	origin: string,
	/** the policy the browser has for the window now: '' or 'same-origin' */
	real: string,
];

const isLoopbackIPv4Range = (
	text: string,
	start: number,
	end: number,
): boolean => {
	const len = end - start;
	if (
		len < 9 ||
		text.charCodeAt(start) !== 49 ||
		text.charCodeAt(start + 1) !== 50 ||
		text.charCodeAt(start + 2) !== 55 ||
		text.charCodeAt(start + 3) !== 46
	)
		return false;
	let i = start + 4;
	for (let part = 0; part < 3; part++) {
		if (part > 0) {
			if (i >= end || text.charCodeAt(i) !== 46) return false;
			i++;
		}
		const segStart = i;
		let value = 0;
		while (i < end) {
			const c = text.charCodeAt(i);
			if (c < 48 || c > 57) break;
			value = value * 10 + (c - 48);
			i++;
		}
		const digits = i - segStart;
		if (
			digits === 0 ||
			digits > 3 ||
			value > 255 ||
			(digits > 1 && text.charCodeAt(segStart) === 48)
		)
			return false;
	}
	return i === end;
};

const isLoopbackIPv4 = (host: string): boolean =>
	isLoopbackIPv4Range(host, 0, host.length);

const isSimpleSubdomainOfLocalhost = (
	text: string,
	start: number,
	end: number,
): boolean => {
	const suffixLen = 10; // '.localhost'
	if (end - start <= suffixLen) return false;
	const subEnd = end - suffixLen;
	if (!text.startsWith('.localhost', subEnd)) return false;
	let prevDot = true;
	for (let i = start; i < subEnd; i++) {
		const c = text.charCodeAt(i);
		if (c === 46) {
			if (prevDot) return false;
			prevDot = true;
		} else if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45) {
			prevDot = false;
		} else {
			return false;
		}
	}
	return !prevDot;
};

const isValidOptionalPort = (
	text: string,
	colon: number,
	end: number,
): boolean => {
	if (colon === end) return true;
	if (text.charCodeAt(colon) !== 58) return false;
	const start = colon + 1;
	const len = end - start;
	if (len === 0 || len > 5) return false;
	let port = 0;
	for (let i = start; i < end; i++) {
		const c = text.charCodeAt(i);
		if (c < 48 || c > 57) return false;
		port = port * 10 + (c - 48);
	}
	return port <= 65535;
};

const isHttpLoopbackOrigin = (origin: string): boolean => {
	const len = origin.length;
	let authEnd = len;
	for (let i = 7; i < len; i++) {
		const c = origin.charCodeAt(i);
		if (c === 47 || c === 63 || c === 35) {
			authEnd = i;
			break;
		}
	}
	if (authEnd <= 7) return false;
	if (origin.charCodeAt(7) === 91) {
		// [::1] with optional :port
		if (authEnd < 12 || !origin.startsWith('[::1]', 7)) return false;
		return isValidOptionalPort(origin, 12, authEnd);
	}
	let hostEnd = authEnd;
	for (let i = 7; i < authEnd; i++) {
		if (origin.charCodeAt(i) === 58) {
			hostEnd = i;
			break;
		}
	}
	if (!isValidOptionalPort(origin, hostEnd, authEnd)) return false;
	const hostLen = hostEnd - 7;
	if (hostLen < 9) return false;
	const last = origin.charCodeAt(hostEnd - 1);
	if (last === 116) {
		if (hostLen === 9 && origin.startsWith('localhost', 7)) return true;
		return isSimpleSubdomainOfLocalhost(origin, 7, hostEnd);
	}
	if (last >= 48 && last <= 57) return isLoopbackIPv4Range(origin, 7, hostEnd);
	return false;
};

/**
 * A response's opener policy as Chrome takes it: the header's token (its
 * parameters dropped), '' (unsafe-none) for none, an unknown or malformed
 * one, and on an origin that is not potentially trustworthy, where the
 * header is ignored
 */
export function openerPolicy(value: string | null, origin: string): string {
	if (value === null) return '';
	switch (value) {
		case 'same-origin':
		case 'same-origin-allow-popups':
		case 'noopener-allow-popups':
			return trustworthy(origin) ? value : '';
		case 'unsafe-none':
		case '':
			return '';
	}
	const semi = value.indexOf(';');
	const token = (semi === -1 ? value : value.slice(0, semi)).trim();
	if (
		token !== 'same-origin' &&
		token !== 'same-origin-allow-popups' &&
		token !== 'noopener-allow-popups'
	)
		return '';
	return trustworthy(origin) ? token : '';
}

/** whether an origin is potentially trustworthy (https, or a loopback host) */
export function trustworthy(origin: string): boolean {
	if ((origin.charCodeAt(0) | 32) !== 104) return false;
	const fastHost = fastCanonicalHost(origin);
	if (fastHost !== null) {
		if (origin.charCodeAt(4) === 115) return true;
		return fastHost === 'localhost' || fastHost.endsWith('.localhost');
	}
	if (origin.startsWith('http://') && isHttpLoopbackOrigin(origin)) return true;
	try {
		const url = new URL(origin);
		if (url.protocol === 'https:') return true;
		if (url.protocol !== 'http:') return false;
		const host = url.hostname;
		return (
			host === 'localhost' ||
			host.endsWith('.localhost') ||
			isLoopbackIPv4(host) ||
			host === '[::1]'
		);
	} catch (error) {
		return false;
	}
}

/**
 * Whether a top-level navigation from the active document (`facts`) to a
 * response of `policy` at `origin` leaves the browsing context group
 */
export function switchesGroup(
	[initial, active, activeOrigin]: OpenerFacts,
	policy: string,
	origin: string,
): boolean {
	if (active === '' && policy === '') return false;
	// a popup's first document: an opener that allows popups keeps one
	// without a policy, whatever its origin
	if (
		initial &&
		(active === 'same-origin-allow-popups' ||
			active === 'noopener-allow-popups') &&
		policy === ''
	)
		return false;
	if (policy === 'noopener-allow-popups') return true;
	if (active === policy && activeOrigin === origin) return false;
	return true;
}

/**
 * The policy the browser gets for a document that `switches` (or not)
 * from a window whose policy it has now is `real`: '' sends none
 */
export function realPolicy(real: string, switches: boolean): string {
	const now = real === 'same-origin' ? 'same-origin' : '';
	if (!switches) return now;
	return now === 'same-origin' ? '' : 'same-origin';
}
