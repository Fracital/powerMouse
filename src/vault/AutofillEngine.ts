import { CipherType, UriMatchType, type VaultCipher } from './types';

const AUTOFILL_URI_REGEX_CACHE_MAX = 128;
const autofillUriRegexCache = new Map<string, RegExp | null>();

function getCompiledUriRegex(pattern: string): RegExp | null {
	let re = autofillUriRegexCache.get(pattern);
	if (re === undefined) {
		try {
			re = new RegExp(pattern, 'i');
		} catch {
			// invalid regex in vault item
			re = null;
		}
		if (autofillUriRegexCache.size >= AUTOFILL_URI_REGEX_CACHE_MAX) {
			let drop = Math.max(1, AUTOFILL_URI_REGEX_CACHE_MAX >> 3);
			for (const oldest of autofillUriRegexCache.keys()) {
				autofillUriRegexCache.delete(oldest);
				if (--drop <= 0) break;
			}
		}
		autofillUriRegexCache.set(pattern, re);
	}
	return re;
}

// Common multi-part public suffixes and shared multi-tenant hosting suffixes
// so credentials never leak across independent sites (e.g., a.github.io -> b.github.io).
const MULTI_PART_SUFFIXES = new Set([
	'co.uk',
	'org.uk',
	'ac.uk',
	'gov.uk',
	'me.uk',
	'net.uk',
	'com.au',
	'net.au',
	'org.au',
	'edu.au',
	'gov.au',
	'co.nz',
	'net.nz',
	'org.nz',
	'co.jp',
	'ne.jp',
	'or.jp',
	'ac.jp',
	'go.jp',
	'com.br',
	'net.br',
	'org.br',
	'com.mx',
	'org.mx',
	'co.in',
	'net.in',
	'org.in',
	'co.za',
	'com.sg',
	'com.hk',
	'com.tw',
	'co.kr',
	'com.cn',
	'co.il',
	'com.tr',
	'com.ar',
	'com.pl',
	'eu.org',
	'github.io',
	'gitlab.io',
	'pages.dev',
	'workers.dev',
	'vercel.app',
	'netlify.app',
	'herokuapp.com',
	'appspot.com',
	'web.app',
	'firebaseapp.com',
]);

function isIpAddress(host: string): boolean {
	const len = host.length;
	if (len === 0) return false;
	if (host.charCodeAt(0) === 91 && host.charCodeAt(len - 1) === 93) return true;
	if (len >= 7 && len <= 15) {
		let dots = 0;
		let digits = 0;
		let ok = true;
		for (let i = 0; i < len; i++) {
			const c = host.charCodeAt(i);
			if (c >= 48 && c <= 57) {
				if (++digits > 3) {
					ok = false;
					break;
				}
			} else if (c === 46) {
				if (digits === 0 || ++dots > 3) {
					ok = false;
					break;
				}
				digits = 0;
			} else {
				ok = false;
				break;
			}
		}
		if (ok && dots === 3 && digits > 0) return true;
	}
	return host.includes(':');
}

function normalizeHost(hostname: string): string {
	const lower = hostname.trim().toLowerCase();
	let end = lower.length;
	while (end > 0 && lower.charCodeAt(end - 1) === 46) end--;
	return end === lower.length ? lower : lower.slice(0, end);
}

/**
 * Compute the registrable domain (eTLD+1) of a hostname.
 * Returns the full hostname for IP addresses and single-label hosts (e.g., localhost).
 */
export function getRegistrableDomain(hostname: string): string {
	const host = normalizeHost(hostname);
	if (!host || isIpAddress(host)) return host;
	const d1 = host.lastIndexOf('.');
	if (d1 <= 0) return host;
	const d2 = host.lastIndexOf('.', d1 - 1);
	if (d2 === -1) return host;
	const lastTwo = host.slice(d2 + 1);
	if (MULTI_PART_SUFFIXES.has(lastTwo)) {
		if (d2 === 0) return host;
		const d3 = host.lastIndexOf('.', d2 - 1);
		return d3 === -1 ? host : host.slice(d3 + 1);
	}
	return lastTwo;
}

const BARE_HOST_URL_RE = /^[a-z0-9.-]+(?::\d+)?(?:\/.*)?$/i;

function parseUrlSafe(raw: string): URL | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (trimmed.indexOf(':') !== -1) {
		try {
			return new URL(trimmed);
		} catch {
			// fall through for host:port without scheme
		}
	}
	if (!trimmed.includes('://') && BARE_HOST_URL_RE.test(trimmed)) {
		try {
			return new URL(`https://${trimmed}`);
		} catch {
			return null;
		}
	}
	return null;
}

interface ParsedUriInfo {
	protocol: string;
	port: string;
	host: string;
	domain: string | null;
}

const PARSED_URI_CACHE_MAX = 512;
const parsedUriCache = new Map<string, ParsedUriInfo | null>();

function getParsedUriInfo(rawUri: string): ParsedUriInfo | null {
	const cached = parsedUriCache.get(rawUri);
	if (cached !== undefined) return cached;
	const saved = parseUrlSafe(rawUri);
	let info: ParsedUriInfo | null = null;
	if (saved && (saved.protocol === 'http:' || saved.protocol === 'https:')) {
		const host = normalizeHost(saved.hostname);
		info = {
			protocol: saved.protocol,
			port: saved.port,
			host,
			domain: getRegistrableDomain(host),
		};
	}
	if (parsedUriCache.size >= PARSED_URI_CACHE_MAX) {
		let drop = Math.max(1, PARSED_URI_CACHE_MAX >> 3);
		for (const oldest of parsedUriCache.keys()) {
			parsedUriCache.delete(oldest);
			if (--drop <= 0) break;
		}
	}
	parsedUriCache.set(rawUri, info);
	return info;
}

/**
 * Match saved login ciphers against a target URL using strict origin / eTLD+1
 * matching. Never leaks credentials across different registrable domains,
 * never matches HTTPS credentials onto insecure HTTP pages, and respects
 * `neverSaveHosts` and `UriMatchType`.
 */
export function matchCredentialsForUrl(
	targetUrl: string,
	ciphers: VaultCipher[],
	neverSaveHosts: string[] = [],
): VaultCipher[] {
	const target = parseUrlSafe(targetUrl);
	if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:'))
		return [];

	const targetHost = normalizeHost(target.hostname);
	for (let i = 0; i < neverSaveHosts.length; i++) {
		if (normalizeHost(neverSaveHosts[i]) === targetHost) return [];
	}

	const targetDomain = getRegistrableDomain(targetHost);
	const scored: Array<{ cipher: VaultCipher; rank: number }> = [];

	for (const cipher of ciphers) {
		if (cipher.deletedDate) continue;
		if (cipher.type !== CipherType.Login) continue;
		const uris = cipher.login?.uris;
		if (!uris || uris.length === 0) continue;

		let bestRank = 0;
		for (const entry of uris) {
			const matchType = entry.match ?? UriMatchType.Domain;
			if (matchType === UriMatchType.Never) continue;
			const rawUri = entry.uri?.trim();
			if (!rawUri) continue;

			if (matchType === UriMatchType.Exact) {
				if (target.href === rawUri) {
					bestRank = Math.max(bestRank, 4);
				}
				continue;
			}

			if (matchType === UriMatchType.StartsWith) {
				if (target.href.startsWith(rawUri)) {
					bestRank = Math.max(bestRank, 3);
				}
				continue;
			}

			if (matchType === UriMatchType.RegularExpression) {
				const re = getCompiledUriRegex(rawUri);
				if (re !== null && re.test(target.href)) {
					bestRank = Math.max(bestRank, 2);
				}
				continue;
			}

			const saved = getParsedUriInfo(rawUri);
			if (!saved) continue;

			// Do not downgrade an HTTPS credential onto an insecure HTTP page
			if (saved.protocol === 'https:' && target.protocol === 'http:') {
				continue;
			}

			if (matchType === UriMatchType.Host) {
				if (saved.host === targetHost && saved.port === target.port) {
					bestRank = Math.max(bestRank, 3);
				}
				continue;
			}

			// Default: UriMatchType.Domain (eTLD+1)
			if (saved.domain && saved.domain === targetDomain) {
				const rank = saved.host === targetHost ? 3 : 1;
				bestRank = Math.max(bestRank, rank);
			}
		}

		if (bestRank > 0) {
			scored.push({ cipher, rank: bestRank });
		}
	}

	const len = scored.length;
	if (len === 0) return [];
	if (len === 1) return [scored[0].cipher];

	let sorted = true;
	for (let i = 1; i < len; i++) {
		if (compareScoredCipher(scored[i - 1], scored[i]) > 0) {
			sorted = false;
			break;
		}
	}
	if (!sorted) scored.sort(compareScoredCipher);

	const result = new Array<VaultCipher>(len);
	for (let i = 0; i < len; i++) {
		result[i] = scored[i].cipher;
	}
	return result;
}

function compareScoredCipher(
	a: { cipher: VaultCipher; rank: number },
	b: { cipher: VaultCipher; rank: number },
): number {
	if (b.rank !== a.rank) return b.rank - a.rank;
	if (a.cipher.favorite !== b.cipher.favorite) {
		return a.cipher.favorite ? -1 : 1;
	}
	return a.cipher.name.localeCompare(b.cipher.name);
}

// ---- DOM Form Detection & Autofill (Worker ShadowFrame + SW/Desktop Frames) -------------------

export interface DetectedForm {
	form: HTMLFormElement | null;
	usernameInput: HTMLInputElement | null;
	passwordInput: HTMLInputElement | null;
	confirmPasswordInput: HTMLInputElement | null;
	isSignup: boolean;
}

const USERNAME_HINTS = /user|email|login|account|identifier|handle|phone|uid/i;
const SIGNUP_HINTS = /sign[\s_-]?up|register|create|new[\s_-]?password|join/i;

function isVisibleInput(input: HTMLInputElement): boolean {
	if (input.disabled || input.readOnly) return false;
	const rawType = input.type || 'text';
	let type: string;
	switch (rawType.length) {
		case 4:
			if (rawType === 'text' || rawType === 'file') return rawType === 'text';
			type = rawType.toLowerCase();
			break;
		case 5:
			if (rawType === 'email') return true;
			if (rawType === 'radio' || rawType === 'image' || rawType === 'reset')
				return false;
			type = rawType.toLowerCase();
			break;
		case 6:
			if (rawType === 'search') return true;
			if (rawType === 'hidden' || rawType === 'submit' || rawType === 'button')
				return false;
			type = rawType.toLowerCase();
			break;
		case 8:
			if (rawType === 'password') return true;
			if (rawType === 'checkbox') return false;
			type = rawType.toLowerCase();
			break;
		default:
			return true;
	}
	if (
		type === 'hidden' ||
		type === 'submit' ||
		type === 'button' ||
		type === 'checkbox' ||
		type === 'radio' ||
		type === 'file' ||
		type === 'image' ||
		type === 'reset'
	) {
		return false;
	}
	return true;
}

function isUsernameCandidate(input: HTMLInputElement): boolean {
	if (input.disabled || input.readOnly) return false;
	const rawType = input.type || 'text';
	if (rawType === 'email') return true;
	if (rawType !== 'text' && rawType !== 'tel') {
		const type = rawType.toLowerCase();
		if (type === 'email') return true;
		if (type !== 'text' && type !== 'tel') return false;
	}
	const rawAc = input.getAttribute('autocomplete');
	if (rawAc && rawAc.length >= 5 && rawAc !== 'off') {
		switch (rawAc) {
			case 'username':
			case 'email':
				return true;
			case 'current-password':
			case 'new-password':
			case 'one-time-code':
				break;
			default: {
				const ac = rawAc.toLowerCase();
				if (ac.includes('username') || ac.includes('email')) return true;
				break;
			}
		}
	}
	const meta = `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') ?? ''}`;
	return USERNAME_HINTS.test(meta);
}

function detectInContainer(
	container: ParentNode,
	form: HTMLFormElement | null,
): DetectedForm | null {
	const inputs = container.querySelectorAll('input');
	let passwordInput: HTMLInputElement | null = null;
	let confirmPasswordInput: HTMLInputElement | null = null;
	let passwordCount = 0;
	let passwordIdx = -1;
	let firstUsernameInput: HTMLInputElement | null = null;

	for (let i = 0; i < inputs.length; i++) {
		const el = inputs[i];
		const t = el.type;
		if (
			isVisibleInput(el) &&
			t.length === 8 &&
			(t.charCodeAt(0) | 32) === 112 &&
			(t.charCodeAt(1) | 32) === 97 &&
			(t.charCodeAt(2) | 32) === 115 &&
			(t.charCodeAt(3) | 32) === 115 &&
			(t.charCodeAt(4) | 32) === 119 &&
			(t.charCodeAt(5) | 32) === 111 &&
			(t.charCodeAt(6) | 32) === 114 &&
			(t.charCodeAt(7) | 32) === 100
		) {
			if (passwordCount === 0) {
				passwordInput = el;
				passwordIdx = i;
			} else if (passwordCount === 1) {
				confirmPasswordInput = el;
			}
			passwordCount++;
		}
		if (!firstUsernameInput && isUsernameCandidate(el)) {
			firstUsernameInput = el;
		}
	}

	if (passwordCount === 0 && !firstUsernameInput) {
		return null;
	}

	// Pick the username input closest before the first password input, or the first username candidate
	let usernameInput: HTMLInputElement | null = null;
	if (passwordInput) {
		for (let i = passwordIdx - 1; i >= 0; i--) {
			const cand = inputs[i];
			const ct = cand.type || 'text';
			let isTypeOk = ct === 'text' || ct === 'email' || ct === 'tel';
			if (
				!isTypeOk &&
				(ct.length === 3 || ct.length === 4 || ct.length === 5)
			) {
				const low = ct.toLowerCase();
				isTypeOk = low === 'text' || low === 'email' || low === 'tel';
			}
			if (isUsernameCandidate(cand) || (isVisibleInput(cand) && isTypeOk)) {
				usernameInput = cand;
				break;
			}
		}
	}
	if (!usernameInput && firstUsernameInput) {
		usernameInput = firstUsernameInput;
	}

	const pwAutocomplete = (
		passwordInput?.getAttribute('autocomplete') ?? ''
	).toLowerCase();
	const formMeta = form
		? `${form.id} ${form.name} ${form.className} ${form.getAttribute('action') ?? ''}`
		: '';
	const isSignup =
		passwordCount >= 2 ||
		pwAutocomplete.includes('new-password') ||
		SIGNUP_HINTS.test(formMeta);

	return {
		form,
		usernameInput,
		passwordInput,
		confirmPasswordInput,
		isSignup,
	};
}

/**
 * Detect login / signup forms inside a Document, ShadowRoot, or Element
 * (works for both Worker mode ShadowFrame/ViewportHost and SW/desktop frames).
 */
export function detectLoginForms(
	root: Document | ShadowRoot | Element,
): DetectedForm[] {
	const results: DetectedForm[] = [];
	const forms = Array.from(root.querySelectorAll('form'));
	const seenInputs = new Set<HTMLInputElement>();

	for (const form of forms) {
		const detected = detectInContainer(form, form);
		if (detected && (detected.passwordInput || detected.usernameInput)) {
			results.push(detected);
			if (detected.usernameInput) seenInputs.add(detected.usernameInput);
			if (detected.passwordInput) seenInputs.add(detected.passwordInput);
			if (detected.confirmPasswordInput) {
				seenInputs.add(detected.confirmPasswordInput);
			}
		}
	}

	// Also handle SPA forms that have no enclosing <form> element
	const pwNodes = root.querySelectorAll('input[type="password"]');
	let hasOrphanPassword = false;
	for (let i = 0; i < pwNodes.length; i++) {
		const el = pwNodes[i];
		if (
			el instanceof HTMLInputElement &&
			!seenInputs.has(el) &&
			isVisibleInput(el)
		) {
			hasOrphanPassword = true;
			break;
		}
	}
	if (hasOrphanPassword) {
		const detected = detectInContainer(root, null);
		if (detected) results.push(detected);
	}

	return results;
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
	const proto =
		input.ownerDocument?.defaultView?.HTMLInputElement?.prototype ??
		HTMLInputElement.prototype;
	const desc = Object.getOwnPropertyDescriptor(proto, 'value');
	if (desc?.set) {
		desc.set.call(input, value);
	} else {
		input.value = value;
	}
	input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
	input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

/**
 * Fill username and/or password inputs cleanly, triggering React/Vue/native
 * `input` and `change` events.
 */
export function fillCredentials(
	target: {
		usernameInput?: HTMLInputElement | null;
		passwordInput?: HTMLInputElement | null;
	},
	credentials: { username?: string | null; password?: string | null },
): boolean {
	let filled = false;
	if (
		target.usernameInput &&
		credentials.username !== undefined &&
		credentials.username !== null
	) {
		setNativeInputValue(target.usernameInput, credentials.username);
		filled = true;
	}
	if (
		target.passwordInput &&
		credentials.password !== undefined &&
		credentials.password !== null
	) {
		setNativeInputValue(target.passwordInput, credentials.password);
		filled = true;
	}
	return filled;
}

export interface FormWatcherCallbacks {
	getUrl: () => string;
	onFocusField?: (info: {
		input: HTMLInputElement;
		kind: 'username' | 'password';
		form: DetectedForm;
		rect: DOMRect;
	}) => void;
	onSubmitCredentials?: (creds: {
		url: string;
		username: string;
		password: string;
		isSignup: boolean;
	}) => void;
}

/**
 * Attach focus and credential-submission listeners to a Document, ShadowRoot,
 * or Element. Returns a cleanup function that removes all listeners.
 */
export function attachFormWatcher(
	root: Document | ShadowRoot | Element,
	callbacks: FormWatcherCallbacks,
): () => void {
	let lastSubmitted = '';

	const emitSubmit = (detected: DetectedForm) => {
		const password = detected.passwordInput?.value ?? '';
		if (!password) return;
		const username = detected.usernameInput?.value?.trim() ?? '';
		const url = callbacks.getUrl();
		const fingerprint = `${url}\0${username}\0${password}`;
		if (fingerprint === lastSubmitted) return;
		lastSubmitted = fingerprint;
		callbacks.onSubmitCredentials?.({
			url,
			username,
			password,
			isSignup: detected.isSignup,
		});
	};

	const onFocusIn = (ev: Event) => {
		const target = ev.target;
		if (!(target instanceof HTMLInputElement)) return;
		const forms = detectLoginForms(root);
		for (const f of forms) {
			if (f.usernameInput === target) {
				callbacks.onFocusField?.({
					input: target,
					kind: 'username',
					form: f,
					rect: target.getBoundingClientRect(),
				});
				return;
			}
			if (f.passwordInput === target || f.confirmPasswordInput === target) {
				callbacks.onFocusField?.({
					input: target,
					kind: 'password',
					form: f,
					rect: target.getBoundingClientRect(),
				});
				return;
			}
		}
	};

	const onSubmit = (ev: Event) => {
		const formEl = ev.target instanceof HTMLFormElement ? ev.target : null;
		const forms = detectLoginForms(root);
		const matched = formEl
			? forms.find((f) => f.form === formEl)
			: forms.find((f) => f.passwordInput?.value);
		if (matched) emitSubmit(matched);
	};

	const onKeyDown = (ev: Event) => {
		const kev = ev as KeyboardEvent;
		if (kev.key !== 'Enter') return;
		if (!(ev.target instanceof HTMLInputElement)) return;
		const forms = detectLoginForms(root);
		const matched = forms.find(
			(f) => f.passwordInput === ev.target || f.usernameInput === ev.target,
		);
		if (matched) emitSubmit(matched);
	};

	root.addEventListener('focusin', onFocusIn, true);
	root.addEventListener('submit', onSubmit, true);
	root.addEventListener('keydown', onKeyDown, true);

	return () => {
		root.removeEventListener('focusin', onFocusIn, true);
		root.removeEventListener('submit', onSubmit, true);
		root.removeEventListener('keydown', onKeyDown, true);
	};
}

export const AutofillEngine = {
	getRegistrableDomain,
	matchCredentialsForUrl,
	detectLoginForms,
	fillCredentials,
	attachFormWatcher,
};
