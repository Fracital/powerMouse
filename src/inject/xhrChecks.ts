// What XMLHttpRequest checks before a request leaves, as the XHR standard
// and Chrome do, for the document's stand-in and the worker's: the method
// open() takes and the header setRequestHeader() takes. Errors are the
// calling realm's (`global`), since a page tells them apart by constructor
// and name, and each has a stack, as the browser's do.

import { withStack } from './nativeErrors';

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const NON_LATIN1 = /[^\0-\xff]/;
const FAILED_HEADER =
	"Failed to execute 'setRequestHeader' on 'XMLHttpRequest': ";

const isHttpWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13;

const trimHttpWs = (text: string): string => {
	const len = text.length;
	let start = 0;
	while (start < len && isHttpWs(text.charCodeAt(start))) start++;
	let end = len;
	while (end > start && isHttpWs(text.charCodeAt(end - 1))) end--;
	return start === 0 && end === len ? text : text.slice(start, end);
};

// the methods whose case the browser normalizes; any other is sent as written
const isNormalizedMethod = (upper: string): boolean =>
	upper === 'DELETE' ||
	upper === 'GET' ||
	upper === 'HEAD' ||
	upper === 'OPTIONS' ||
	upper === 'POST' ||
	upper === 'PUT';

const isForbiddenMethod = (upper: string): boolean =>
	upper === 'CONNECT' || upper === 'TRACE' || upper === 'TRACK';

type Realm = typeof globalThis;

/** open()'s method as it is sent: a SyntaxError for no token, a SecurityError for a forbidden one */
export function checkedMethod(global: Realm, method: unknown): string {
	const text = String(method);
	if (text === 'GET' || text === 'POST') return text;
	if (!TOKEN.test(text))
		throw withStack(
			new global.DOMException(
				`Failed to execute 'open' on 'XMLHttpRequest': '${text}' is not a valid HTTP method.`,
				'SyntaxError',
			),
		);
	const upper = text.toUpperCase();
	if (isForbiddenMethod(upper))
		throw withStack(
			new global.DOMException(
				`Failed to execute 'open' on 'XMLHttpRequest': '${text}' HTTP method is unsupported.`,
				'SecurityError',
			),
		);
	return isNormalizedMethod(upper) ? upper : text;
}

/**
 * setRequestHeader()'s name and value as they are kept (the value without
 * the white space around it), checked in the browser's order: a TypeError
 * for a missing argument or a string that is no byte string, the
 * InvalidStateError of a request that is not `opened`, a SyntaxError for a
 * name that is no token or a value with a NUL or a line break.
 */
export function checkedHeader(
	global: Realm,
	args: ArrayLike<unknown>,
	opened: boolean,
): [string, string] {
	if (args.length < 2)
		throw new global.TypeError(
			`${FAILED_HEADER}2 arguments required, but only ${args.length} present.`,
		);
	const header = String(args[0]);
	const text = String(args[1]);
	if (NON_LATIN1.test(header) || NON_LATIN1.test(text))
		throw new global.TypeError(
			`${FAILED_HEADER}String contains non ISO-8859-1 code point.`,
		);
	if (!opened) throw notOpened(global, 'setRequestHeader');
	const trimmed = trimHttpWs(text);
	if (!TOKEN.test(header))
		throw withStack(
			new global.DOMException(
				`${FAILED_HEADER}'${header}' is not a valid HTTP header field name.`,
				'SyntaxError',
			),
		);
	if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r'))
		throw withStack(
			new global.DOMException(
				`${FAILED_HEADER}'${trimmed}' is not a valid HTTP header field value.`,
				'SyntaxError',
			),
		);
	return [header, trimmed];
}

/** the InvalidStateError of a call that needs an opened, unsent request */
export function notOpened(global: Realm, method: string): DOMException {
	return withStack(
		new global.DOMException(
			`Failed to execute '${method}' on 'XMLHttpRequest': The object's state must be OPENED.`,
			'InvalidStateError',
		),
	);
}
