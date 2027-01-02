import { APART_ROUTE } from '../isolation';

// The agent of the documents a Document-Isolation-Policy of the proxy's own
// isolates (src/controller/apart.ts): a hidden document of the proxy's
// origin the controller starts, served with that policy so that it is in
// their agent cluster, which reaches them and answers the controller for
// them. Its route answers only a token the controller gave over its own
// channel, once: a page that navigates a frame there gets nothing.

const tokens = new Map<string, string>();
/** how many tokens wait at most (a controller asks for one at a time) */
const KEPT = 8;
const isApartToken = (token: string): boolean => {
	const len = token.length;
	if (len < 16 || len > 64) return false;
	for (let i = 0; i < len; i++) {
		const c = token.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 45
		)
			continue;
		return false;
	}
	return true;
};
function escapeAttr(script: string): string {
	let last = 0;
	let out = '';
	const len = script.length;
	for (let i = 0; i < len; i++) {
		const c = script.charCodeAt(i);
		let ent: string;
		if (c === 38) ent = '&#38;';
		else if (c === 34) ent = '&#34;';
		else if (c === 60) ent = '&#60;';
		else if (c === 62) ent = '&#62;';
		else continue;
		out += script.slice(last, i) + ent;
		last = i + 1;
	}
	return last === 0 ? script : out + script.slice(last);
}
const AGENT_RESPONSE_INIT: ResponseInit = {
	headers: {
		'content-type': 'text/html; charset=utf-8',
		'cache-control': 'no-store',
		// in the cluster of the documents this policy isolates (either
		// value: two such documents of one origin reach each other)
		'document-isolation-policy': 'isolate-and-credentialless',
	},
};

/** the controller starts an agent at the route with `token`, which runs `script` */
export function allowApartAgent(token: string, script: string) {
	if (
		typeof token !== 'string' ||
		typeof script !== 'string' ||
		!isApartToken(token)
	)
		return;
	const origin = location.origin;
	const originLen = origin.length;
	let sameOrigin = false;
	if (origin !== 'null' && script.startsWith(origin)) {
		if (script.length === originLen) {
			sameOrigin = true;
		} else {
			const boundary = script.charCodeAt(originLen);
			sameOrigin = boundary === 47 || boundary === 63 || boundary === 35;
		}
	}
	if (!sameOrigin) {
		if (!script.includes(':')) return;
		try {
			if (new URL(script).origin !== origin) return;
		} catch (error) {
			return;
		}
	}
	tokens.delete(token);
	if (tokens.size >= KEPT) tokens.delete(tokens.keys().next().value!);
	tokens.set(token, script);
}

/** the agent's document for the route's `token`, once; null for any other */
export function apartAgentResponse(token: string): Response | null {
	const script = tokens.get(token);
	if (script === undefined) return null;
	tokens.delete(token);
	const safeScript = escapeAttr(script);
	return new Response(
		`<!doctype html><meta charset="utf-8"><title>STomp</title><script src="${safeScript}"></script>`,
		AGENT_RESPONSE_INIT,
	);
}

/** the route's pattern under the scope, with the token as its group */
export const APART_AGENT_PATH = new RegExp(`^/${APART_ROUTE}/([\\w-]{16,64})$`);

// The clients the proxy serves with that policy, by id: an inline document
// one of them registers (an about:blank or javascript: document's copy, a
// data: or blob: document: src/server/inline.ts) is served with it too,
// in their cluster, as natively such a document inherits its creator's
const apartClients = new Set<string>();
const KEPT_CLIENTS = 512;

/** the document the client `id` makes is served with the proxy's Document-Isolation-Policy */
export function rememberApartClient(id: string | undefined) {
	if (!id) return;
	apartClients.delete(id);
	if (apartClients.size >= KEPT_CLIENTS) {
		let removed = 0;
		const target = Math.max(1, KEPT_CLIENTS >> 3);
		for (const oldest of apartClients.values()) {
			apartClients.delete(oldest);
			if (++removed >= target) break;
		}
	}
	apartClients.add(id);
}

/** whether any document was served with the proxy's Document-Isolation-Policy (since the worker started) */
export function anyApartClient(): boolean {
	return apartClients.size > 0;
}

/** whether the client `id`'s document was served with the proxy's Document-Isolation-Policy */
export function apartClient(id: string | undefined): boolean {
	return apartClients.size > 0 && !!id && apartClients.has(id);
}
