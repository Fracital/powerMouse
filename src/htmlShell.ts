// The HTML shell (modifyHTML), apart from src/rewriteHTML.ts: the worker
// serves it for every document it rewrites, and in a page it is a deferred
// part (src/inject/dom/deferredParts.ts), since a document bundle writes a
// shell itself only for a document the page makes that no worker serves
// (an srcdoc, an object's copy, a javascript: URL's markup, a data: frame).
// The statements the shells write for their client are here too, which the
// XML shell (src/xmlShell.ts) writes as well.
import { escapeText } from 'entities/escape';
import type { AdblockPage } from './blocker/types';
import { Config } from './config';
import type { PolicyText, ScriptFacts } from './csp';
import { helperNames } from './helperNames';
import { CACHE_MARK_SHAPE, realmCacheMark } from './memoryMark';
import type { Prewritten } from './prewrite';
import type { ReferrerInfo } from './referrerPolicy';
import { providedShell } from './rewriteHTML';
import { BUNDLE_CLIENT, injectDocumentJS, rewriterLibJS } from './routeURL';
import type { ControlInfo } from './serviceWorkerTypes';
import type { SiteFacts } from './siteFacts';
import StompURL from './StompURL';
import {
	CSP_FACTS,
	SHELL_END,
	SHELL_MARKUP,
	SW_CONTROL,
	WORKER_BASE,
} from './transport/messages';
import {
	ACTIVATION_FACTORY,
	DEFERRED_FACTORY,
	LIGHT_FACTORY,
	PASSKEYS_FACTORY,
} from './version';

const NONCE_STRIP_TEST_RE = /[^\w+/=-]/;
const NONCE_STRIP_RE = /[^\w+/=-]/g;
const HEX_CHARS = '0123456789abcdef';
const HEX_BYTE: string[] = new Array(256);
for (let c = 0; c < 256; c++) {
	HEX_BYTE[c] = HEX_CHARS[c >> 4] + HEX_CHARS[c & 15];
}
let libraryDecls = '';

function safeJson(value: unknown): string {
	const json = JSON.stringify(value);
	if (json === undefined) return 'undefined';
	let lt = json.indexOf('<');
	if (lt === -1) return json;
	let out = '';
	let last = 0;
	while (lt !== -1) {
		out += json.slice(last, lt) + '\\u003c';
		last = lt + 1;
		lt = json.indexOf('<', last);
	}
	return out + json.slice(last);
}

function escapeGapText(value: string): string {
	const json = JSON.stringify(value);
	const len = json.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const code = json.charCodeAt(i);
		if (code !== 60 && code < 0x7f) continue;
		if (i > start) out += json.slice(start, i);
		out += '\\u' + HEX_BYTE[code >>> 8] + HEX_BYTE[code & 255];
		start = i + 1;
	}
	return start === 0 ? json : start < len ? out + json.slice(start) : out;
}

/**
 * The shell's first script (src/gapView.ts), for a document of `url` (its
 * real URL) whose referrer is `referrer` ('' for none, and for one its
 * client works out from its parent): its URL keeps the route's fragment,
 * which is the page's
 */
export function gapView(url: URL, referrer: string): string {
	const rawHref = url.href;
	const hash = rawHref.indexOf('#');
	const href = hash < 0 ? rawHref : rawHref.slice(0, hash);
	return `(()=>{const d=document,u=${escapeGapText(href)},r=${escapeGapText(referrer)},h=${escapeGapText(url.hostname)},g=(v)=>({get:v,configurable:true}),f=()=>{const l=location.href,i=l.indexOf("#");return i<0?u:u+l.slice(i)},n=Object.getOwnPropertyDescriptor(Document.prototype,"domain");Object.defineProperties(d,{URL:g(f),documentURI:g(f),baseURI:g(f),referrer:g(()=>r),domain:{get:()=>h,set:(v)=>n.set.call(d,v),configurable:true}})})()`;
}

/**
 * The shell's branch for a window the browser kept from an initial
 * about:blank that a client of another origin than the document's was
 * made for (DocumentClient keptFor): the document leaves it, before any of
 * it runs, for a window of its own (leaveKept), as natively it never shows
 * in that one. Comes before the branch that takes a kept client. (A client
 * that cannot leave throws here, and the document stays empty.) Between
 * real origins only: under an opaque one (a sandbox) every navigation is
 * to another origin, which its maker never injects (ContextModule
 * pendingForeign).
 */
export function leftKept(client: string, url: StompURL): string {
	const { origin } = url.url;
	if (origin === 'null') return '';
	return `} else if (${JSON.stringify(client)} in globalThis && typeof ${client}.keptFor === 'string' && ${client}.keptFor !== ${JSON.stringify(origin)}) {
	${client}.leaveKept();
`;
}

/** the shell's statement that hands the client its document's referrer (none without one) */
export function referred(
	client: string,
	referrer: ReferrerInfo | undefined,
): string {
	if (!referrer) return '';
	// a URL's query may hold `<`: never let it close the shell's script
	const info = safeJson(referrer);
	return `\t${client}.setReferrer(document, ${info});`;
}

/**
 * The shell's statement that gives the client its site's cache mark
 * (src/memoryMark.ts): the one the service worker set on the document's URL,
 * else the one of the realm that builds the shell (a blob: or javascript:
 * document is its builder's site's). Always made, with '' for none: a
 * window the browser kept from its initial document takes the mark of the
 * document it shows now.
 */
export function marked(client: string, url: StompURL): string {
	const mark = url.mark ?? realmCacheMark();
	return `\n\t${client}.cacheMark = ${JSON.stringify(CACHE_MARK_SHAPE.test(mark) ? mark : '')};`;
}

/**
 * The shell's statement that names its document's script policy for the
 * client it makes (src/csp.ts ScriptFacts), when it has one
 */
export function scriptFacts(facts: ScriptFacts | undefined): string {
	if (!facts) return '';
	return `Reflect.defineProperty(globalThis, ${JSON.stringify(CSP_FACTS)}, { value: ${safeJson(facts)}, configurable: true });\n\t`;
}

/**
 * The shell's statement that gives the client its document's report-to
 * endpoints (src/csp.ts ScriptFacts reportTo), which the inject's
 * deferred delivery reads (src/inject/dom/violationDelivery.ts): a member
 * of the client the bundle itself never names
 */
export function reportEndpoints(
	client: string,
	facts: ScriptFacts | undefined,
): string {
	if (!facts?.reportTo) return '';
	return `\n\t${client}.reportTo = ${safeJson(facts.reportTo)};`;
}

/**
 * The shell's statement that hands the facts to a client the window kept
 * from its initial document (a frame the parent injected before it
 * navigated, whose Window the browser keeps for a document of its origin):
 * the document's own policy is the one its headers name, and the global
 * goes (the client took it otherwise)
 */
export function keptFacts(
	client: string,
	facts: ScriptFacts | undefined,
): string {
	if (!facts) return '';
	const key = JSON.stringify(CSP_FACTS);
	return `\n\tif (${key} in globalThis) { ${client}.scriptFacts = globalThis[${key}]; delete globalThis[${key}]; }`;
}

/**
 * The shell's statement that hands the client the policies of its
 * document's headers the browser applies, each with the page's text it
 * stands for (none without any)
 */
export function policyTexts(
	client: string,
	policies: PolicyText[] | undefined,
): string {
	if (!policies?.length) return '';
	return `\t${client}.policyTexts = ${safeJson(policies)};\n`;
}

/**
 * The shell's statement that tells the client its document's real permissions
 * policy blocks a synchronous XMLHttpRequest (src/server/clientHints.ts
 * syncXHRBlocked): the inject throws for the guest's synchronous requests as
 * the browser would, though the served Permissions-Policy no longer disables
 * the feature (STomp's own inject needs it). Nothing when it is allowed.
 */
export function syncXHR(client: string, blocked: boolean | undefined): string {
	if (!blocked) return '';
	return `\t${client}.syncXHRBlocked = true;\n`;
}

/**
 * The shell's statements that tell the client its host's site and its
 * top's (src/siteFacts.ts), before anything asks: none without facts. A
 * host name is letters, digits, dots and hyphens, but the text is in a
 * script: `<` never closes it. A bundle from before the client took them
 * (one the browser kept across an update) goes on asking the list.
 */
export function sited(client: string, sites: SiteFacts[] | undefined): string {
	const list = sites ?? providedShell().sites;
	if (!list?.length) return '';
	let text = '';
	for (const facts of list)
		text += `	${client}.learnSites?.(${safeJson(facts)});\n`;
	return text;
}

/**
 * The shell that stands in for a document: loads the inject bundle, creates
 * the client and hands it the real markup. A document whose own URL cannot
 * carry the page URL (a blob: document the page built) gets `base`: the
 * shell names the page URL for the client first. `referrer` is what the
 * service worker decided the document's referrer is (a document it served);
 * a shell the page realm builds has none and keeps the browser's. `nonce`:
 * the script policy's nonce of the document that builds the shell, when it
 * runs no script of the page (a sandbox without allow-scripts): an
 * about:srcdoc, about:blank, blob: or data: document inherits that policy,
 * and only the shell's own scripts carry the nonce. `upgradeInsecure`: the
 * document's policy upgrades insecure requests (src/mixedContent.ts).
 * `sites`: what the service worker's list says of the document's host and
 * its top's (src/siteFacts.ts); a shell the page realm builds hands on what
 * its bundle was told.
 * `isolation`: what the document is by its headers, when the host's page is
 * cross-origin isolated (src/isolation.ts isolationFacts).
 */
/** markup a caller adds to the shell, given what its scripts carry (the loading one's, the inline one's) */
export type ShellPart = (loading: string, attribute: string) => string;

export function modifyHTML(
	script: string,
	url: StompURL,
	config: Config,
	base = false,
	referrer?: ReferrerInfo,
	nonce?: string | null,
	/** the emulated service worker registration that controls the document (docs/service-workers.md) */
	control?: ControlInfo,
	/** the document's inline scripts and styles, rewritten already (src/prewrite.ts) */
	prewritten?: Prewritten | null,
	upgradeInsecure = false,
	/** the blocker's cosmetic rules and scriptlets for the document (docs/adblock.md) */
	adblock?: AdblockPage | null,
	sites?: SiteFacts[],
	/** the document is a proxied top the service worker serves: its shell loads the rewriter library */
	top = false,
	isolation?: string,
	/** what the document's Origin-Agent-Cluster asked for (DocumentClient.agentCluster) */
	agentCluster?: 'site' | 'origin',
	/** the policies of its headers the browser applies, with the page's texts (src/csp.ts browserHeaders) */
	policies?: PolicyText[],
	/** its script policy, for the client (src/csp.ts ScriptFacts); its nonce is the shell's scripts' */
	facts?: ScriptFacts,
	/** its real permissions policy blocks a synchronous XHR (src/server/clientHints.ts syncXHRBlocked) */
	syncXHRBlocked?: boolean,
	/** the service worker serves the document: its shell answers for it in the gap (src/gapView.ts) */
	served = false,
	/** the client the document's navigation makes, as the worker that serves it knows (DocumentClient.servedClient) */
	clientId?: string,
	/** what goes before the inject bundle's script (the extensions' runtime and content scripts, docs/extensions.md) */
	before?: ShellPart,
	/** validated Onion-Location URL advertised by a top-level HTTPS response */
	onionLocation?: string,
): string {
	const { head, tail } = shell(
		script,
		url,
		config,
		base,
		referrer,
		nonce,
		control,
		upgradeInsecure,
		false,
		adblock,
		sites,
		top,
		isolation,
		agentCluster,
		policies,
		facts,
		syncXHRBlocked,
		served,
		undefined,
		clientId,
		before,
		onionLocation,
	);
	return head + tail(prewritten);
}

/**
 * The shell of modifyHTML for a document the service worker serves, in two
 * pieces: `head`, which the page can have at once (the inject bundle's
 * script, and the markup, kept in a global of the shell), and `tail`, which
 * creates the client and hands it the markup and the prewritten table once
 * the rewrite workers are done with it. The browser loads and runs the
 * inject bundle while they work.
 */
export function modifyHTMLStreamed(
	script: string,
	url: StompURL,
	config: Config,
	referrer?: ReferrerInfo,
	control?: ControlInfo,
	upgradeInsecure = false,
	adblock?: AdblockPage | null,
	sites?: SiteFacts[],
	/** as modifyHTML's */
	top = false,
	isolation?: string,
	/** what the document's Origin-Agent-Cluster asked for (DocumentClient.agentCluster) */
	agentCluster?: 'site' | 'origin',
	/** as modifyHTML's */
	policies?: PolicyText[],
	/** as modifyHTML's */
	facts?: ScriptFacts,
	/** as modifyHTML's */
	syncXHRBlocked?: boolean,
	/**
	 * where the client reads the markup from, as it comes (the worker's
	 * MARKUP_ROUTE): the shell holds none of it, and `script` is not read
	 */
	stream?: string,
	/** as modifyHTML's */
	clientId?: string,
	before?: ShellPart,
	onionLocation?: string,
): { head: string; tail: (prewritten: Prewritten | null) => string } {
	return shell(
		script,
		url,
		config,
		false,
		referrer,
		undefined,
		control,
		upgradeInsecure,
		true,
		adblock,
		sites,
		top,
		isolation,
		agentCluster,
		policies,
		facts,
		syncXHRBlocked,
		true,
		stream,
		clientId,
		before,
		onionLocation,
	);
}

function shell(
	script: string,
	url: StompURL,
	config: Config,
	base: boolean,
	referrer: ReferrerInfo | undefined,
	nonce: string | null | undefined,
	control: ControlInfo | undefined,
	upgradeInsecure: boolean,
	/** the markup goes in the head, the client takes it from the global */
	streamed: boolean,
	adblock?: AdblockPage | null,
	sites?: SiteFacts[],
	top = false,
	isolation?: string,
	/** what the document's Origin-Agent-Cluster asked for (DocumentClient.agentCluster) */
	agentCluster?: 'site' | 'origin',
	policies?: PolicyText[],
	facts?: ScriptFacts,
	syncXHRBlocked?: boolean,
	served = false,
	stream?: string,
	clientId?: string,
	before?: ShellPart,
	onionLocation?: string,
): { head: string; tail: (prewritten?: Prewritten | null) => string } {
	// if(fragment) return '<script>document.currentScript.replaceWith(globalstomp.cloneIntoNewNode())
	// a shell the page realm builds is of a document that inherits the
	// builder's policy, and its facts (and its sync-xhr state) with it
	const provided = providedShell();
	facts ??= provided.facts;
	syncXHRBlocked ??= provided.syncXHRBlocked;
	nonce ??= facts?.nonce;
	const names = helperNames(config);
	const clientKey = JSON.stringify(names.client);
	const markupKey =
		streamed && stream === undefined ? JSON.stringify(SHELL_MARKUP) : '';
	const markup = () => escapeText(JSON.stringify(script));
	const controlled =
		(control
			? `globalThis[${JSON.stringify(SW_CONTROL)}] = ${safeJson(control)};\n\t`
			: '') + scriptFacts(facts);
	// the blocker's cosmetic rules and scriptlets, handed to the client before
	// the markup: the scriptlets run before the page's first script, the
	// rules apply as the markup lands (docs/adblock.md)
	const blocked =
		adblock &&
		(adblock.hide.length ||
			adblock.procedural.length ||
			adblock.script ||
			!adblock.generichide)
			? `\n\t${names.client}.adblock(${safeJson(adblock)});\n`
			: '';
	const inject = (
		prewritten?: Prewritten | null,
	) => `if (!(${clientKey} in globalThis) && typeof globalThis.createClient !== 'function') {
	document.write("Stomp bundle did not load. See devtools output for more information.");
${leftKept(names.client, url)}} else {
	${controlled}if (!(${clientKey} in globalThis))
		createClient(${safeJson(config)}, ${safeJson(url.codec.key)});
	else {
		delete globalThis.createClient;
		${names.client}.takeNamedBase();${
			served
				? `
		delete document.URL; delete document.documentURI; delete document.baseURI; delete document.referrer; delete document.domain;`
				: ''
		}
	}${keptFacts(names.client, facts)}${reportEndpoints(names.client, facts)}${marked(names.client, url)}${
		clientId
			? `
	${names.client}.servedClient = ${safeJson(clientId)};`
			: ''
	}

${sited(names.client, sites)}${referred(names.client, referrer)}${policyTexts(names.client, policies)}${syncXHR(names.client, syncXHRBlocked)}${
		upgradeInsecure
			? `
	${names.client}.upgradeInsecureRequests = true;`
			: ''
	}${
		isolation === undefined
			? ''
			: `
	${names.client}.isolation = ${JSON.stringify(isolation)};`
	}${
		agentCluster === undefined
			? ''
			: `
	${names.client}.agentCluster = ${JSON.stringify(agentCluster)};`
	}${
		onionLocation
			? `
	${names.client}.onionLocation = ${safeJson(onionLocation)};`
			: ''
	}
	if (!${names.client}.applied) try {
		${names.client}.apply(true);
	} catch(error) {
		document.write("Failure applying Stomp hooks. See devtools output for more information.");
		throw error;
	}

${blocked}
	try {
		${
			stream !== undefined
				? `${names.client}.loadHTMLStream(${safeJson(stream)}`
				: `${names.client}.loadHTML(${
						streamed
							? `(() => { const markup = globalThis[${markupKey}]; delete globalThis[${markupKey}]; return markup; })()`
							: markup()
					}`
		}${
			prewritten &&
			(prewritten.scripts.length ||
				prewritten.styles.length ||
				prewritten.handlers?.length)
				? `, ${escapeText(JSON.stringify(JSON.stringify(prewritten)))}`
				: ''
		});
	} catch(error) {
		document.write("Failure loading Stomp HTML. See devtools output for more information.");
		throw error;
	}
}`;

	const attribute = nonce
		? ` nonce="${NONCE_STRIP_TEST_RE.test(nonce) ? nonce.replace(NONCE_STRIP_RE, '') : nonce}"`
		: '';
	// the scripts that load by URL carry the nonce only where no policy lets
	// them through by it (ScriptFacts.loadsByNonce), or where the nonce is a
	// sandbox's (no allow-scripts), which lets nothing else through
	const loading =
		facts?.nonce === nonce && !facts?.loadsByNonce ? '' : attribute;
	const baseScript = base
		? `<script${attribute}>globalThis[${JSON.stringify(WORKER_BASE)}] = ${safeJson(url.toString())};</script>`
		: '';
	const kept =
		streamed && stream === undefined
			? `<script${attribute}>globalThis[${markupKey}] = ${markup()};</script>`
			: '';
	const library = top ? libraryScripts(url, config, attribute, loading) : '';
	// what another document reads of this one until its bundle runs: first,
	// as the parser may wait on the library's script (its file only assigns
	// functions, read once the bundle runs)
	const gap = served
		? `<script${attribute}>${gapView(url.url, referrer && 'referrer' in referrer ? referrer.referrer : '')}</script>`
		: '';
	return {
		head: `<!DOCTYPE HTML><html><head><meta charset="utf-8" /></head><body>${gap}${baseScript}${library}${before ? before(loading, attribute) : ''}<script${loading} src="${injectDocumentJS(url, config)}" ${BUNDLE_CLIENT}="${names.client}"></script>${kept}`,
		// the empty script after the one that loads the page: the client
		// writes the page at its end tag (DocumentClient.loadHTML), before the
		// shell's parse could end; a type no script runs as, so no policy
		// judges it
		tail: (prewritten) =>
			`<script${attribute}>${inject(prewritten)}</script><script type="${SHELL_END}"></script></body></html>`,
	};
}

/**
 * The scripts that load the light rewriter library in a proxied top's shell,
 * before the inject bundle (the parser fetches the two together, from the
 * HTTP cache: the controller fetched the file when it started). The library
 * is the wasm glue; no document bundle carries it. The top evaluates it in a
 * realm of its own and the frames under it share that copy. It is what
 * rewrites what a page's first task does (eval, new Function, an inline
 * script or style) in the module the controller compiled, which the copy
 * compiles from its bytes itself (src/inject/rewriter.ts provideModule) if
 * the rewrite comes before the compiled module has arrived. The file assigns
 * its factory to a name, made here so that it is never enumerable; the bundle
 * takes it and deletes the name as it loads. A frame shares its top's library
 * and gets none of this. `attribute`: what the shell's own scripts carry (a
 * nonce, the XHTML namespace).
 */
export function libraryScripts(
	url: StompURL,
	config: Config,
	attribute: string,
	/** what the script that loads the file carries */
	loading = attribute,
) {
	if (!libraryDecls) {
		// the file assigns the light library's factory, and the document bundle's
		// deferred statements' functions, to these names (build.js)
		libraryDecls =
			`Reflect.defineProperty(globalThis, ${JSON.stringify(LIGHT_FACTORY)}, { writable: true, configurable: true });` +
			`Reflect.defineProperty(globalThis, ${JSON.stringify(DEFERRED_FACTORY)}, { writable: true, configurable: true });` +
			`Reflect.defineProperty(globalThis, ${JSON.stringify(PASSKEYS_FACTORY)}, { writable: true, configurable: true });` +
			`Reflect.defineProperty(globalThis, ${JSON.stringify(ACTIVATION_FACTORY)}, { writable: true, configurable: true });`;
	}
	return `<script${attribute}>${libraryDecls}</script><script${loading} src="${rewriterLibJS(url, config)}"></script>`;
}
