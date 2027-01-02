// navigator.registerProtocolHandler() and unregisterProtocolHandler() past
// the browser's own refusals of their arguments' count and receiver, a
// deferred part of the document bundle (./deferredParts.ts), made at a
// page's first such call (./modules/Navigator.ts installs the wrappers). A
// protocol handler would be registered for the proxy origin, with the
// browser's prompt naming it: the call is accepted silently, like a denied
// prompt, after the checks the browser makes first (the safelisted schemes
// and `web+` names, a URL with `%s`).
import { withStack } from '../nativeErrors';

/** the schemes a handler may be registered for without `web+` */
const SAFE_SCHEMES: Record<string, 1 | undefined> = {
	__proto__: null,
	bitcoin: 1,
	ftp: 1,
	ftps: 1,
	geo: 1,
	im: 1,
	irc: 1,
	ircs: 1,
	magnet: 1,
	mailto: 1,
	matrix: 1,
	mms: 1,
	news: 1,
	nntp: 1,
	openpgp4fpr: 1,
	sftp: 1,
	sip: 1,
	sms: 1,
	smsto: 1,
	ssh: 1,
	tel: 1,
	urn: 1,
	webcal: 1,
	wtai: 1,
	xmpp: 1,
} as unknown as Record<string, 1 | undefined>;

function isWebPlusScheme(s: string): boolean {
	const len = s.length;
	if (
		len < 5 ||
		s.charCodeAt(0) !== 119 ||
		s.charCodeAt(1) !== 101 ||
		s.charCodeAt(2) !== 98 ||
		s.charCodeAt(3) !== 43
	)
		return false;
	for (let i = 4; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c < 97 || c > 122) return false;
	}
	return true;
}

/** what a call of `name` with `args` (two or more) answers: undefined, or the browser's error */
export function protocolHandler(
	global: typeof globalThis,
	name: string,
	args: unknown[],
): undefined {
	const scheme = String(args[0]);
	const lower = scheme.toLowerCase();
	if (!SAFE_SCHEMES[lower] && !isWebPlusScheme(lower))
		throw withStack(
			new global.DOMException(
				`Failed to execute '${name}' on 'Navigator': The scheme '${scheme}' doesn't belong to the scheme allowlist. Please prefix non-allowlisted schemes with the string 'web+'.`,
				'SecurityError',
			),
		);
	const url = String(args[1]);
	if (!url.includes('%s'))
		throw withStack(
			new global.DOMException(
				`Failed to execute '${name}' on 'Navigator': The url provided ('${url}') does not contain '%s'.`,
				'SyntaxError',
			),
		);
	return undefined;
}
