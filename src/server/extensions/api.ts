// The worker's two doors to its extension backend (docs/extensions.md
// "Architecture"): the controllers' `extensions` RPC (install, list,
// enable, remove, update) and the contexts' `<directory>extapi` route
// (chrome.storage, dynamic rules, registered scripts, cookies, management,
// webRequest listeners, a service worker's fetch handler, scripts to
// inject, and the Web Store page's calls). A context's call is a fetch
// from its own document, so the worker knows its client: an extension page
// is the extension's by its URL, a content document shows the token its
// shell was given.
import { extensionOfURL, extensionURL } from '../../extensions/origin';
import {
	CONTENT_SCRIPT_ROUTE,
	ExtensionError,
	type ExtensionCommand,
	type ReportedError,
	type WebRequestListener,
} from '../../extensions/types';
import {
	definition,
	documentToken,
	fileBody,
	injectionSource,
	isolatedSource,
	worldDefinition,
} from './contentScripts';
import { fetchEvents } from './fetchEvents';
import type { ExtensionRegistry } from './registry';
import { scriptCache } from './store';
import { webRequests } from './webRequest';
import { storeCall } from './webstore';

declare const self: ServiceWorkerGlobalScope;

/** an error as the RPC carries it (a message only): `[ext:<code>] <message>` */
export function errorText(error: unknown): string {
	if (error instanceof ExtensionError)
		return `[ext:${error.code}] ${error.message}`;
	if (error instanceof Error) return error.message;
	try {
		return String(error);
	} catch {
		return 'Unknown error';
	}
}

/** a controller's command */
export async function extensionCommand(
	registry: ExtensionRegistry,
	command: ExtensionCommand,
	download: (url: string) => Promise<Uint8Array>,
): Promise<unknown> {
	try {
		switch (command.op) {
			case 'install':
				return await registry.install(command, download);
			case 'list':
				await registry.sweepThemes();
				return await registry.list();
			case 'theme': {
				await registry.sweepThemes();
				const current = registry.currentTheme();
				return current ? await registry.themePayload(current) : null;
			}
			case 'themes':
				return await registry.themes();
			case 'resetTheme':
				await registry.resetTheme();
				return undefined;
			case 'get':
				return await registry.infoOf(command.id);
			case 'enable': {
				const info = await registry.setEnabled(command.id, command.enabled);
				if (!command.enabled) {
					webRequests.forget(command.id);
					fetchEvents.forget(command.id);
				}
				return info;
			}
			case 'remove':
				webRequests.forget(command.id);
				fetchEvents.forget(command.id);
				await registry.remove(command.id);
				return undefined;
			case 'update':
				return await registry.update(command.id, download);
			case 'storage':
				return await registry.storage(
					command.id,
					command.area,
					command.call,
					command.args,
				);
			case 'dnr':
				return await registry.dnrCall(command.id, command.call, command.args);
			case 'place': {
				const tabId = Number(command.tabId);
				if (Number.isInteger(tabId))
					registry.placeClient(String(command.client), tabId);
				return undefined;
			}
			case 'expect': {
				const tabId = Number(command.tabId);
				if (Number.isInteger(tabId))
					registry.expectNavigation(String(command.url), tabId);
				return undefined;
			}
			case 'frame':
				return registry.frameIdOf(String(command.client));
			case 'sameFrame':
				registry.linkFrame(String(command.client), String(command.previous));
				return undefined;
			case 'grant': {
				const tabId = Number(command.tabId);
				if (Number.isInteger(tabId))
					registry.grantActiveTab(String(command.id), tabId);
				return undefined;
			}
			case 'errors':
				return await registry.errors(command.id);
			case 'clearErrors': {
				let ids: number[] | undefined;
				if (Array.isArray(command.ids)) {
					ids = [];
					for (let i = 0; i < command.ids.length; i++) {
						const n = Number(command.ids[i]);
						if (Number.isInteger(n)) ids.push(n);
					}
				}
				await registry.clearErrors(command.id, ids);
				return undefined;
			}
			case 'collectErrors':
				return await registry.setCollectErrors(command.id, !!command.on);
			case 'developerMode':
				if (typeof command.on === 'boolean')
					return await registry.setDeveloperMode(command.on);
				await registry.ready();
				return registry.developerMode;
			case 'siteHosts':
				return await registry.setSiteHosts(
					String(command.id),
					Array.isArray(command.hosts) ? command.hosts.map(String) : [],
				);
			case 'commands':
				return await registry.commands();
			case 'setShortcut':
				return await registry.setShortcut(
					command.id,
					String(command.name),
					String(command.shortcut ?? ''),
				);
			case 'setCommandScope':
				return await registry.setCommandScope(
					command.id,
					String(command.name),
					String(command.scope),
				);
			case 'reload':
				webRequests.forget(command.id);
				fetchEvents.forget(command.id);
				return await registry.reload(command.id);
			case 'files':
				return await registry.filesOf(command.id);
			case 'pin':
				return await registry.setPinned(
					String(command.id),
					command.pinned === true,
				);
			case 'contentRules':
				return await registry.contentRules(
					String(command.id),
					Array.isArray(command.rules) ? command.rules : undefined,
				);
			case 'siteAccess':
				return await registry.setSiteAccess(
					String(command.id),
					command.access,
					command.url,
				);
			default:
				throw new ExtensionError(
					'unsupported',
					`${(command as { op: string }).op} is not an extensions command.`,
				);
		}
	} catch (error) {
		throw new Error(errorText(error), { cause: error });
	}
}

/** what a context's call is allowed: an extension page all its extension may, a content document its storage */
type Standing = 'page' | 'content' | null;
type CachedStanding =
	| { standing: 'page' }
	| { standing: 'content'; token: string };

const standings = new Map<string, CachedStanding>();

async function standingOf(
	registry: ExtensionRegistry,
	id: string,
	client: string,
	token: unknown,
	realURL: (routed: string) => string,
): Promise<Standing> {
	const key = `${id}|${client}`;
	const kept = standings.get(key);
	if (kept) {
		if (kept.standing === 'page') {
			standings.delete(key);
			standings.set(key, kept);
			return 'page';
		}
		if (typeof token === 'string' && token === kept.token) {
			standings.delete(key);
			standings.set(key, kept);
			return 'content';
		}
		return null;
	}
	let standing: Standing = null;
	const found = client ? await self.clients.get(client) : undefined;
	if (found && extensionOfURL(realURL(found.url)) === id) standing = 'page';
	else if (
		typeof token === 'string' &&
		client &&
		token === (await documentToken(id, client))
	)
		standing = 'content';
	if (standing === 'page') {
		standings.set(key, { standing: 'page' });
	} else if (standing === 'content' && typeof token === 'string') {
		standings.set(key, { standing: 'content', token });
	}
	if (standing && standings.size > 2048) {
		let removed = 0;
		for (const oldest of standings.keys()) {
			standings.delete(oldest);
			if (++removed >= 256) break;
		}
	}
	return standing;
}

interface ApiCall {
	ext: string;
	token?: string;
	/** the calling context's id (webRequest's registrations) */
	context?: string;
	area: string;
	call: string;
	args: unknown[];
}

const isContentArea = (area: string): boolean =>
	area === 'storage' || area === 'errors';

const JSON_NO_STORE_HEADERS = {
	'content-type': 'application/json',
	'cache-control': 'no-store',
};

function reply(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body ?? null), {
		status,
		headers: JSON_NO_STORE_HEADERS,
	});
}

/** a stack frame's URL as the worker read it: a routed one is its real URL */
function realFrameURL(url: string, realURL: (routed: string) => string) {
	try {
		return realURL(url);
	} catch (error) {
		return url;
	}
}

/** answer a context's `extapi` call */
export async function extensionApi(
	registry: ExtensionRegistry,
	request: Request,
	client: string | undefined,
	channel: string,
	realURL: (routed: string) => string,
	rewriteJS: (source: string, url: string) => string,
	rewriteCSS: (css: string, file: string) => string,
): Promise<Response> {
	if (request.method !== 'POST') return reply(405, { error: 'POST only' });
	let raw: unknown;
	try {
		raw = await request.json();
	} catch (error) {
		return reply(400, { error: 'The call is not JSON.' });
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw))
		return reply(400, { error: 'The call is not JSON.' });
	const call = raw as ApiCall;
	if ((call as { store?: unknown })?.store === true) {
		// Only a navigation to the store got this grant, bound to its new client and controller.
		if (
			!client ||
			typeof call.token !== 'string' ||
			call.token !== (await documentToken(`store:${channel}`, client))
		)
			return reply(403, {
				error: `This page may not call ${call.area}.${call.call}.`,
			});
		const answer = await storeCall(
			registry,
			channel,
			client,
			realURL,
			String(call.area),
			String(call.call),
			Array.isArray(call.args) ? call.args : [],
		);
		return reply(answer.status, answer.body);
	}
	const id = String(call?.ext ?? '');
	const standing = await standingOf(
		registry,
		id,
		client ?? '',
		call.token,
		realURL,
	);
	if (!standing || (standing === 'content' && !isContentArea(call.area)))
		return reply(403, {
			error: `This context may not call ${call.area}.${call.call} of ${id}.`,
		});
	const args = Array.isArray(call.args) ? call.args : [];
	try {
		let value: unknown;
		switch (call.area) {
			case 'storage':
				if (
					standing === 'content' &&
					String(args[0]) === 'session' &&
					!(await registry.sessionOpen(id))
				)
					throw new ExtensionError(
						'unsupported',
						'Access to storage is not allowed from this context.',
					);
				value = await registry.storage(
					id,
					String(args[0]),
					call.call,
					args.slice(1),
				);
				break;
			case 'dnr':
				value = await registry.dnrCall(id, call.call, args);
				break;
			case 'scripting':
				value = await registry.scripting(id, call.call, args);
				break;
			case 'userScripts':
				value = await registry.userScripts(id, call.call, args);
				break;
			case 'permissions':
				value = await registry.permissions(id, call.call, args);
				break;
			case 'cookies':
				value = await registry.cookieCall(id, call.call, args);
				break;
			case 'management':
				value = await registry.management(id, call.call, args);
				break;
			case 'errors': {
				// a context's error for the error console (Chrome's ErrorConsole)
				const reported = (args[0] ?? {}) as ReportedError;
				await registry.ready();
				registry.reportError(id, {
					...reported,
					stackTrace: (Array.isArray(reported.stackTrace)
						? reported.stackTrace
						: []
					).map((frame) => ({
						...frame,
						url: realFrameURL(String(frame?.url ?? ''), realURL),
					})),
					contextUrl: realFrameURL(String(reported.contextUrl ?? ''), realURL),
				});
				value = undefined;
				break;
			}
			case 'commands': {
				// commands.getAll: the manifest's commands with the shortcuts they run on now
				const extCommands = registry.get(id)?.manifest.commands;
				const allCommands = await registry.commands();
				const out: { description: string; name: string; shortcut: string }[] =
					[];
				for (let i = 0; i < allCommands.length; i++) {
					const command = allCommands[i];
					if (command.id !== id) continue;
					const { name, shortcut } = command;
					if (!((extCommands && name in extCommands) || shortcut)) continue;
					out.push({
						// (the manifest's words: '' for an action command with none)
						description: String(extCommands?.[name]?.description ?? ''),
						name,
						shortcut,
					});
				}
				value = out;
				break;
			}
			case 'icon':
				// setIcon's path: the file, which the runtime decodes (an
				// extension page reads its own files; the host cannot route one)
				await registry.ready();
				value = await registry.fileData(id, String(args[0] ?? ''));
				break;
			case 'runtime':
				if (call.call === 'ranVersion') value = await registry.ranVersion(id);
				else throw new ExtensionError('unsupported', `runtime.${call.call}`);
				break;
			case 'webRequest': {
				const loaded = registry.get(id);
				await webRequests.register(
					String(call.context ?? client ?? ''),
					channel,
					id,
					(args[0] as WebRequestListener[]) ?? [],
					!!loaded?.blocking,
				);
				value = undefined;
				break;
			}
			case 'serviceWorker':
				// the page an MV3 worker runs in has a fetch handler, or none
				await fetchEvents.register(
					String(call.context ?? client ?? ''),
					channel,
					id,
					!!args[0],
				);
				value = undefined;
				break;
			case 'css': {
				// insertCSS / removeCSS: the files' or the code's text, localized
				// and rewritten as the extension's stylesheet
				const source = (args[0] ?? {}) as { files?: string[]; code?: string };
				const loaded = registry.get(id);
				if (!loaded)
					throw new ExtensionError('not-found', `No extension ${id}.`);
				let text = typeof source.code === 'string' ? source.code : '';
				let file = 'injected.css';
				for (const path of source.files ?? []) {
					const clean = stripLeadingSlashes(path);
					if (!loaded.record.files.includes(clean))
						throw new ExtensionError(
							'not-found',
							`Could not load file: '${path}'.`,
						);
					text += `\n${await registry.source(loaded, clean)}`;
					file = clean;
				}
				value = rewriteCSS(
					registry.localizeCSS(loaded, text),
					extensionURL(id, file),
				);
				break;
			}
			case 'execute':
				value = await prepareExecution(
					registry,
					id,
					channel,
					args[0] as ExecuteSource,
					rewriteJS,
				);
				break;
			default:
				throw new ExtensionError('unsupported', `${call.area} is not an area.`);
		}
		return reply(200, { value: value ?? null });
	} catch (error) {
		return reply(200, {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** what scripting.executeScript / tabs.executeScript run: files of the extension's, or code */
export interface ExecuteSource {
	files?: string[];
	code?: string;
	world?: 'ISOLATED' | 'MAIN' | 'USER_SCRIPT';
}

const stripLeadingSlashes = (path: string): string => {
	if (path.charCodeAt(0) !== 47) return path;
	let i = 1;
	while (i < path.length && path.charCodeAt(i) === 47) i++;
	return path.slice(i);
};

const UTF8_ENCODER = new TextEncoder();
const HEX = '0123456789abcdef';

function encodeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len > 128) return UTF8_ENCODER.encode(text);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const c = text.charCodeAt(i);
		if (c > 127) return UTF8_ENCODER.encode(text);
		out[i] = c;
	}
	return out;
}

async function digest(text: string): Promise<string> {
	const hash = await crypto.subtle.digest(
		'SHA-256',
		encodeAsciiOrUtf8(text) as BufferSource,
	);
	const bytes = new Uint8Array(hash);
	let out = '';
	for (let i = 0; i < 16; i++) {
		const b = bytes[i];
		out += HEX[b >> 4] + HEX[b & 0xf];
	}
	return out;
}

/**
 * A script to inject, rewritten and kept under a route of its own
 * (`<directory>extcs/<id>/x/<hash>.js`): the target document loads it as a
 * script element (no string becomes code in the page, whatever its policy
 * says of eval), and it defines a function the runtime calls
 */
async function prepareExecution(
	registry: ExtensionRegistry,
	id: string,
	channel: string,
	source: ExecuteSource,
	rewriteJS: (source: string, url: string) => string,
): Promise<{ route: string; key: string }> {
	await registry.ready();
	const loaded = registry.get(id);
	if (!loaded) throw new ExtensionError('not-found', `No extension ${id}.`);
	let code: string;
	let file = '';
	if (typeof source?.code === 'string') code = source.code;
	else if (source?.files?.length) {
		const parts: string[] = [];
		for (const path of source.files) {
			const clean = stripLeadingSlashes(path);
			if (!loaded.record.files.includes(clean))
				throw new ExtensionError(
					'not-found',
					`Could not load file: '${path}'.`,
				);
			parts.push(await registry.source(loaded, clean));
		}
		code = parts[0];
		for (let i = 1; i < parts.length; i++) code += `\n;\n${parts[i]}`;
		file = stripLeadingSlashes(source.files[0]);
	} else
		throw new ExtensionError(
			'bad-source',
			'Exactly one of func and files must be specified.',
		);
	const world =
		source.world === 'MAIN' || source.world === 'USER_SCRIPT'
			? source.world
			: 'ISOLATED';
	// (a file's route evaluates its code: kept apart from what a route made
	// before that kept)
	const key = `x${await digest(`${world}\n${file ? 'file\n' : ''}${code}`)}`;
	const route = `${channel}${CONTENT_SCRIPT_ROUTE}/${id}/x/${key}.js`;
	const url = new URL(route, location.origin).href;
	const cache = await caches.open(scriptCache(id));
	if (!(await cache.match(url))) {
		// the last expression's value is the result, as Chrome reports it:
		// the code's completion value becomes the function's return (an
		// isolated world's code is its world's: worldDefinition)
		const at = extensionURL(id, file || 'injected.js');
		let script: string;
		if (world === 'ISOLATED') script = worldDefinition(id, key, code, at);
		else {
			const rewritten = rewriteJS(
				world === 'MAIN' ? code : isolatedSource(code),
				at,
			);
			// (a file's completion value is its result; a function's call
			// hands its own)
			script = definition(
				id,
				key,
				world,
				file ? fileBody(rewritten) : rewritten,
				true,
			);
		}
		await cache.put(
			url,
			new Response(script, {
				headers: { 'content-type': 'text/javascript; charset=utf-8' },
			}),
		);
		// (and the code, for a document that makes no world: SHARED)
		if (world === 'ISOLATED')
			await cache.put(
				injectionSource(url),
				new Response(JSON.stringify({ code, url: at }), {
					headers: { 'content-type': 'application/json' },
				}),
			);
	}
	return { route, key };
}
