// Extension commands' shortcuts (docs/extensions.md "Keyboard shortcuts"),
// as Chrome 157 writes, checks and matches them: the text is
// `Ctrl+Alt+Command+Shift+<key>` in that order (Command::AcceleratorToString),
// the keys are cr_shortcut_util's, a shortcut needs Ctrl or Alt (or
// Command), never both Ctrl and Alt (cr_shortcut_input on Windows and
// Linux), and a media key takes no modifier. Types and pure functions only:
// the controller (its key matching) and the worker (its store) import it.

/** the commands that click the extension's button, by manifest version */
export const ACTION_COMMANDS = [
	'_execute_action',
	'_execute_browser_action',
	'_execute_page_action',
];

/** what the shortcuts page says of an action command (IDS_EXTENSION_COMMANDS_GENERIC_ACTIVATE) */
export const ACTION_DESCRIPTION = 'Activate the extension';

const MEDIA_KEYS = [
	'MediaNextTrack',
	'MediaPlayPause',
	'MediaPrevTrack',
	'MediaStop',
];

const isMediaKey = (key: string): boolean =>
	key === 'MediaNextTrack' ||
	key === 'MediaPlayPause' ||
	key === 'MediaPrevTrack' ||
	key === 'MediaStop';

/** the keys a shortcut may end in besides A-Z and 0-9 */
const NAMED_KEYS = [
	'Comma',
	'Period',
	'Up',
	'Down',
	'Left',
	'Right',
	'Insert',
	'Delete',
	'Home',
	'End',
	'PageUp',
	'PageDown',
	'Space',
	'Tab',
	...MEDIA_KEYS,
];

const NAMED_KEY_MAP: Record<string, string> = Object.create(null);
for (const name of NAMED_KEYS) NAMED_KEY_MAP[name.toLowerCase()] = name;

/** KeyboardEvent.code to a shortcut's key */
function codeToKey(code: string): string | undefined {
	switch (code) {
		case 'Comma':
			return 'Comma';
		case 'Period':
			return 'Period';
		case 'ArrowUp':
			return 'Up';
		case 'ArrowDown':
			return 'Down';
		case 'ArrowLeft':
			return 'Left';
		case 'ArrowRight':
			return 'Right';
		case 'Insert':
			return 'Insert';
		case 'Delete':
			return 'Delete';
		case 'Home':
			return 'Home';
		case 'End':
			return 'End';
		case 'PageUp':
			return 'PageUp';
		case 'PageDown':
			return 'PageDown';
		case 'Space':
			return 'Space';
		case 'Tab':
			return 'Tab';
		case 'MediaTrackNext':
			return 'MediaNextTrack';
		case 'MediaPlayPause':
			return 'MediaPlayPause';
		case 'MediaTrackPrevious':
			return 'MediaPrevTrack';
		case 'MediaStop':
			return 'MediaStop';
		default:
			return undefined;
	}
}

/** Chrome's own spellings of a key in a manifest's suggested_key */
function keyAlias(lower: string): string | undefined {
	switch (lower) {
		case 'ins':
			return 'Insert';
		case 'del':
			return 'Delete';
		case 'pgup':
		case 'pageup':
			return 'PageUp';
		case 'pgdwn':
		case 'pagedown':
			return 'PageDown';
		default:
			return undefined;
	}
}

/** what a key event reads, the parts a shortcut is made of */
export interface KeyLike {
	key?: string;
	code?: string;
	ctrlKey?: boolean;
	altKey?: boolean;
	shiftKey?: boolean;
	metaKey?: boolean;
}

/** why a shortcut was refused, in the words of Chrome's shortcut input */
export const SHORTCUT_ERRORS = {
	start: 'Include either Ctrl or Alt',
	tooMany: 'Use either Ctrl or Alt',
	character: 'Type a letter',
} as const;

interface Parts {
	ctrl: boolean;
	alt: boolean;
	command: boolean;
	shift: boolean;
	key: string;
}

function isAsciiAlnum(s: string): boolean {
	if (s.length !== 1) return false;
	const c = s.charCodeAt(0);
	return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

const formatShortcut = (
	ctrl: boolean,
	alt: boolean,
	command: boolean,
	shift: boolean,
	key: string,
): string =>
	`${ctrl ? 'Ctrl+' : ''}${alt ? 'Alt+' : ''}${command ? 'Command+' : ''}${shift ? 'Shift+' : ''}${key}`;

function asciiUpperChar(ch: string): string {
	const c = ch.charCodeAt(0);
	return c >= 97 && c <= 122 ? String.fromCharCode(c - 32) : ch;
}

function keyName(token: string): string | null {
	if (isAsciiAlnum(token)) return asciiUpperChar(token);
	const lower = token.toLowerCase();
	return keyAlias(lower) ?? NAMED_KEY_MAP[lower] ?? null;
}

/** what is wrong with the parts, null when they make a shortcut */
function problem(parts: Parts): string | null {
	if (isMediaKey(parts.key))
		return parts.ctrl || parts.alt || parts.command || parts.shift
			? SHORTCUT_ERRORS.start
			: null;
	if (parts.ctrl && parts.alt) return SHORTCUT_ERRORS.tooMany;
	if (!parts.ctrl && !parts.alt && !parts.command) return SHORTCUT_ERRORS.start;
	if (!parts.key) return SHORTCUT_ERRORS.character;
	return null;
}

const isAsciiWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

/**
 * A shortcut as Chrome writes it (`Ctrl+Shift+Y`), from a text such as the
 * manifest's or the host's (`ctrl + shift + y`): '' for none; throws the
 * reason Chrome's input gives for one it refuses
 */
export function normalizeShortcut(given: string): string {
	const trimmed = given.trim();
	const len = trimmed.length;
	if (!len) return '';
	let ctrl = false;
	let alt = false;
	let command = false;
	let shift = false;
	let key = '';
	let at = 0;
	while (at <= len) {
		let plus = trimmed.indexOf('+', at);
		if (plus < 0) plus = len;
		let s = at;
		let e = plus;
		while (s < e && isAsciiWs(trimmed.charCodeAt(s))) s++;
		while (e > s && isAsciiWs(trimmed.charCodeAt(e - 1))) e--;
		const tlen = e - s;
		const c0 = tlen > 0 ? trimmed.charCodeAt(s) | 32 : 0;
		if (
			tlen === 4 &&
			c0 === 99 &&
			(trimmed.charCodeAt(s + 1) | 32) === 116 &&
			(trimmed.charCodeAt(s + 2) | 32) === 114 &&
			(trimmed.charCodeAt(s + 3) | 32) === 108
		) {
			ctrl = true;
		} else if (
			tlen === 5 &&
			c0 === 115 &&
			(trimmed.charCodeAt(s + 1) | 32) === 104 &&
			(trimmed.charCodeAt(s + 2) | 32) === 105 &&
			(trimmed.charCodeAt(s + 3) | 32) === 102 &&
			(trimmed.charCodeAt(s + 4) | 32) === 116
		) {
			shift = true;
		} else if (
			tlen === 3 &&
			c0 === 97 &&
			(trimmed.charCodeAt(s + 1) | 32) === 108 &&
			(trimmed.charCodeAt(s + 2) | 32) === 116
		) {
			alt = true;
		} else if (tlen === 1) {
			const ch = trimmed.charCodeAt(s);
			if ((ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90)) {
				if (key) throw new Error(SHORTCUT_ERRORS.character);
				key = trimmed[s];
			} else if (ch >= 97 && ch <= 122) {
				if (key) throw new Error(SHORTCUT_ERRORS.character);
				key = String.fromCharCode(ch - 32);
			} else {
				throw new Error(SHORTCUT_ERRORS.character);
			}
		} else {
			const token = trimmed.slice(s, e).trim();
			const lower = token.toLowerCase();
			if (lower === 'ctrl' || lower === 'control' || lower === 'macctrl')
				ctrl = true;
			else if (lower === 'alt' || lower === 'option') alt = true;
			else if (lower === 'command' || lower === 'cmd' || lower === 'search')
				command = true;
			else if (lower === 'shift') shift = true;
			else {
				const parsedKey = keyName(token);
				if (!parsedKey || key) throw new Error(SHORTCUT_ERRORS.character);
				key = parsedKey;
			}
		}
		if (plus === len) break;
		at = plus + 1;
	}
	const wrong = problem({ ctrl, alt, command, shift, key });
	if (wrong) throw new Error(wrong);
	return formatShortcut(ctrl, alt, command, shift, key);
}

/** the shortcut a key press makes, '' when it makes none (a modifier alone, a key no shortcut takes) */
export function shortcutOfKey(event: KeyLike): string {
	const ctrl = !!event.ctrlKey;
	const alt = !!event.altKey;
	if (ctrl && alt) return '';
	const command = !!event.metaKey;
	const shift = !!event.shiftKey;
	const code = typeof event.code === 'string' ? event.code : '';
	if (!ctrl && !alt && !command) {
		if (shift || !code) return '';
		const mapped = codeToKey(code);
		return mapped && isMediaKey(mapped) ? mapped : '';
	}
	let key = '';
	if (
		code.length === 4 &&
		code.charCodeAt(0) === 75 &&
		code.charCodeAt(1) === 101 &&
		code.charCodeAt(2) === 121
	) {
		const c = code.charCodeAt(3);
		if (c >= 65 && c <= 90) key = code.charAt(3);
	} else if (
		code.length === 6 &&
		code.charCodeAt(0) === 68 &&
		code.charCodeAt(1) === 105 &&
		code.charCodeAt(2) === 103 &&
		code.charCodeAt(3) === 105 &&
		code.charCodeAt(4) === 116
	) {
		const c = code.charCodeAt(5);
		if (c >= 48 && c <= 57) key = code.charAt(5);
	}
	if (!key && code) key = codeToKey(code) ?? '';
	if (!key && typeof event.key === 'string' && isAsciiAlnum(event.key))
		key = asciiUpperChar(event.key);
	if (!key || isMediaKey(key)) return '';
	return formatShortcut(ctrl, alt, command, shift, key);
}

/** the suggested key a manifest gives a command for this platform ('' for none or one Chrome would refuse) */
export function suggestedShortcut(
	suggested: Record<string, string> | string | undefined,
	platform: string,
): string {
	const given =
		typeof suggested === 'string'
			? suggested
			: (suggested?.[platform] ?? suggested?.default ?? '');
	try {
		return normalizeShortcut(String(given));
	} catch {
		return '';
	}
}

/** the manifest's platform key for this browser (Chrome's kKeybindingPlatform*) */
export function shortcutPlatform(userAgent: string): string {
	if (userAgent.includes('Mac OS X') || userAgent.includes('Macintosh'))
		return 'mac';
	if (userAgent.includes('CrOS')) return 'chromeos';
	if (userAgent.includes('Windows')) return 'windows';
	if (userAgent.includes('Linux')) return 'linux';
	return 'default';
}
