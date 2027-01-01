// A rewrite worker (dist/rewriteWorker.js): a dedicated Worker the
// controller starts so that the service worker's script rewrites run on
// threads of their own. The service worker rewrites one script at a time on
// its single thread, so a page of large scripts waits for each in turn;
// with a pool, they are rewritten side by side. Each port the controller
// hands over is a channel to the service worker, which sends a script with
// everything its output depends on and gets back what modifyJS makes of it,
// the same as it would have made itself. It also compiles the content
// blocker's engine from its lists when the service worker asks, and runs
// the blocker's module once on a small engine when the controller hands it
// over (src/blocker/warm.ts).
import { buildEngine } from './blocker/build';
import { warmBlocker } from './blocker/warm';
import { parseConfig } from './config';
import { obfuscateCSS } from './domObfuscate';
import { packRewrite, scriptPreamble } from './prewrite';
import { modifyCSS, type StyleRewrittenBy } from './rewriteCSS';
import { modifyJS, SCRIPT_FILE, type RewrittenBy } from './rewriteJS';
import {
	REWRITE_READY,
	REWRITE_RPC,
	RewriteAnswer,
	RewriteBound,
	RewriteBytesLazy,
	RewriteBytesRequest,
	RewriteCSSRequest,
	RewriteRequest,
} from './rewriteMessages';
import { addRouteScopes } from './routeURL';
import StompURL from './StompURL';
import {
	REWRITE_MODULES,
	REWRITE_PORT,
	REWRITE_WARM_BLOCKER,
} from './transport/messages';
import { RpcHelper } from './transport/rpc';
import { rewriteBytesInWasm } from './wasm/rewriteBytes';
import { takeApart } from './wasm/rewriter';
import {
	adoptModules,
	heldModules,
	SERVING_MEMORY_LIMIT,
	setMemoryLimit,
} from './wasm/thread';

declare const self: DedicatedWorkerGlobalScope;

/** the script's URL as the service worker's rewrite would have it */
function scriptURL(
	request: RewriteRequest | RewriteBytesRequest | RewriteCSSRequest,
): StompURL {
	addRouteScopes(request.scopes);
	const { codec } = parseConfig(request.config, request.codecKey);
	const url = new StompURL(new URL(request.url), codec, request.directory);
	if (typeof request.mark === 'string') url.mark = request.mark;
	return url;
}

function rewrite(request: RewriteRequest): string | RewriteAnswer {
	const url = scriptURL(request);
	const told: RewrittenBy = {};
	const { script, pack } = request;
	const kind = request.type === 'genericModule' ? 'm' : 'c';
	const output = modifyJS(
		script,
		url,
		request.config,
		request.type,
		pack === undefined
			? (request.preamble ?? '')
			: kind === 'c'
				? scriptPreamble(script)
				: '',
		request.source,
		told,
	);
	// (the map of code asked for apart: an inline script of a document,
	// src/prewrite.ts)
	const map = request.source?.apart ? takeApart() : '';
	if (!told.by) return output;
	const answer: RewriteAnswer = {
		output,
		by: told.by,
		...(map ? { map } : {}),
	};
	// (an inline script the rewrite left as it was goes to the page as it is)
	if (pack !== undefined && output !== script) {
		const [rest, at, holder] = packRewrite(kind, script, output, pack);
		answer.output = rest;
		answer.packed = [at, holder];
	}
	return answer;
}

/**
 * A script from its UTF-8 bytes: a Blob of the output's bytes (it goes to
 * the service worker as a handle), or what modifyJS makes of the text they
 * decode to where the module did not answer for them
 */
const UTF8_DECODER = new TextDecoder();

function rewriteBytes(
	request: RewriteBytesRequest,
): [Blob | string | RewriteBytesLazy, Transferable[]] {
	const url = scriptURL(request);
	const bytes = new Uint8Array(request.bytes);
	const omitHolder = !!request.omitHolder;
	const meta: { key?: string } = {};
	const output = rewriteBytesInWasm(
		bytes,
		url,
		request.config,
		request.type,
		request.preamble,
		omitHolder,
		omitHolder ? meta : undefined,
	);
	if (output) {
		if (omitHolder && meta.key) {
			const text =
				bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
					? bytes.subarray(3)
					: bytes;
			return [{ blob: output, key: meta.key, source: new Blob([text]) }, []];
		}
		return [output, []];
	}
	return [
		modifyJS(
			UTF8_DECODER.decode(bytes),
			url,
			request.config,
			request.type,
			request.preamble ?? '',
			SCRIPT_FILE,
		),
		[],
	];
}

function rewriteCSS(request: RewriteCSSRequest): {
	output: string;
	by?: 'wasm';
} {
	const url = scriptURL(request);
	const told: StyleRewrittenBy = {};
	let output = modifyCSS(request.css, url, 'stylesheet', told);
	if (request.config.obfuscateDom)
		output = obfuscateCSS(output, request.config.obfuscateDom);
	return { output, ...(told.by ? { by: told.by } : {}) };
}

function serve(port: MessagePort) {
	const rpc = new RpcHelper<RewriteBound, Record<string, never>>(
		{
			rewrite: async (request) => [rewrite(request), []],
			rewriteBytes: async (request) => rewriteBytes(request),
			rewriteCSS: async (request) => [rewriteCSS(request), []],
			// the blocker's engine, compiled here for the service worker
			// (src/blocker/build.ts); the module and the build's memory go
			// with the call
			buildEngine: async ({ module, lists }) => {
				const engine = buildEngine(await WebAssembly.compile(module), lists);
				return engine ? [engine.buffer, [engine.buffer]] : [null, []];
			},
		},
		REWRITE_RPC,
		(data, transfer) => port.postMessage(data, transfer),
	);
	port.addEventListener('message', (event) => rpc.receive(event.data));
	port.start();
	port.postMessage({ [REWRITE_READY]: true });
}

// this thread rewrites a site's scripts: its instances keep what a large
// one needed for the next
setMemoryLimit(SERVING_MEMORY_LIMIT);

self.addEventListener('message', (event) => {
	if (event.data?.[REWRITE_PORT] && event.ports[0]) serve(event.ports[0]);
	else if (event.data?.[REWRITE_WARM_BLOCKER] instanceof WebAssembly.Module)
		warmBlocker(event.data[REWRITE_WARM_BLOCKER]);
	else if (event.data?.[REWRITE_MODULES])
		// the controller hears which modules this thread holds now
		adoptModules(event.data[REWRITE_MODULES])
			.then(heldModules)
			.then((held) => self.postMessage({ [REWRITE_MODULES]: held }));
});
