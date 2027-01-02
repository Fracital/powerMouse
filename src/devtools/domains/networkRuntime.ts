// CDP Network.*, Runtime.*, Page.*, and Storage.* domains backed by
// structural adapters for NetworkController, StompRealm/StompVM, Page,
// and Storage. Zero hard circular coupling to src/realm/ or src/vdom/.

import { fastCanonicalOrigin } from '../../urlShape';
import {
	CDP_ERROR_CODES,
	CDPProtocolError,
	type CDPBridge,
	type CDPDomainModule,
} from '../CDPBridge';

const NOT_PLAIN = Symbol('notPlain');
const MAX_CLONE_DEPTH = 16;

function clonePlainJson(
	value: unknown,
	depth: number,
	seen: Set<object> | null = null,
): unknown {
	if (depth > MAX_CLONE_DEPTH) return NOT_PLAIN;
	if (
		value === null ||
		typeof value === 'boolean' ||
		typeof value === 'string'
	) {
		return value;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value !== 'object') return NOT_PLAIN;
	if (seen?.has(value)) return NOT_PLAIN;
	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype || 'toJSON' in value) {
			return NOT_PLAIN;
		}
		const nextSeen = seen ?? new Set<object>();
		nextSeen.add(value);
		try {
			const len = value.length;
			const out = new Array(len);
			for (let i = 0; i < len; i++) {
				const desc = Object.getOwnPropertyDescriptor(value, i);
				if (!desc) {
					out[i] = null;
					continue;
				}
				if (desc.get || desc.set) return NOT_PLAIN;
				const item = desc.value;
				if (
					item === undefined ||
					typeof item === 'function' ||
					typeof item === 'symbol'
				) {
					out[i] = null;
				} else if (typeof item === 'bigint') {
					return NOT_PLAIN;
				} else {
					const cloned = clonePlainJson(item, depth + 1, nextSeen);
					if (cloned === NOT_PLAIN) return NOT_PLAIN;
					out[i] = cloned;
				}
			}
			return out;
		} finally {
			nextSeen.delete(value);
		}
	}
	const proto = Object.getPrototypeOf(value);
	if ((proto !== Object.prototype && proto !== null) || 'toJSON' in value) {
		return NOT_PLAIN;
	}
	const nextSeen = seen ?? new Set<object>();
	nextSeen.add(value);
	try {
		const rec = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const k in rec) {
			if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
			const desc = Object.getOwnPropertyDescriptor(rec, k);
			if (!desc || desc.get || desc.set) return NOT_PLAIN;
			const v = desc.value;
			if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
				continue;
			}
			if (typeof v === 'bigint') return NOT_PLAIN;
			const cloned = clonePlainJson(v, depth + 1, nextSeen);
			if (cloned === NOT_PLAIN) return NOT_PLAIN;
			if (k === '__proto__') {
				Object.defineProperty(out, k, {
					value: cloned,
					enumerable: true,
					configurable: true,
					writable: true,
				});
			} else {
				out[k] = cloned;
			}
		}
		return out;
	} finally {
		nextSeen.delete(value);
	}
}

export interface HolyWispStreamMetadata {
	transport: 'holywisp' | 'wisp' | 'webtransport' | 'direct' | string;
	streamId?: number;
	wispVersion?: number;
	muxChannel?: string;
	remoteAddress?: string;
	tlsCipher?: string;
	serverUrl?: string;
	rttMs?: number;
}

export interface NetworkResponseBody {
	body: string;
	base64Encoded: boolean;
}

export type NetworkLifecycleEvent =
	| {
			type: 'requestWillBeSent';
			requestId: string;
			loaderId?: string;
			documentURL?: string;
			url: string;
			method: string;
			headers?: Record<string, string>;
			postData?: string;
			timestamp?: number;
			wallTime?: number;
			resourceType?: string;
			holyWisp?: HolyWispStreamMetadata;
	  }
	| {
			type: 'responseReceived';
			requestId: string;
			loaderId?: string;
			url: string;
			status: number;
			statusText?: string;
			headers?: Record<string, string>;
			mimeType?: string;
			protocol?: string;
			encodedDataLength?: number;
			timestamp?: number;
			resourceType?: string;
			body?: string;
			base64Encoded?: boolean;
			holyWisp?: HolyWispStreamMetadata;
	  }
	| {
			type: 'loadingFinished';
			requestId: string;
			timestamp?: number;
			encodedDataLength?: number;
			body?: string;
			base64Encoded?: boolean;
			holyWisp?: HolyWispStreamMetadata;
	  }
	| {
			type: 'loadingFailed';
			requestId: string;
			timestamp?: number;
			resourceType?: string;
			errorText: string;
			canceled?: boolean;
			holyWisp?: HolyWispStreamMetadata;
	  };

export interface NetworkControllerAdapter {
	getResponseBody?(
		requestId: string,
	):
		| NetworkResponseBody
		| null
		| undefined
		| Promise<NetworkResponseBody | null | undefined>;
	subscribe?(listener: (event: NetworkLifecycleEvent) => void): () => void;
}

export interface RealmConsoleEvent {
	type:
		| 'log'
		| 'debug'
		| 'info'
		| 'error'
		| 'warning'
		| 'dir'
		| 'table'
		| 'trace'
		| 'clear';
	args: unknown[];
	executionContextId?: number;
	timestamp?: number;
}

export interface RealmExceptionEvent {
	text: string;
	exception?: unknown;
	lineNumber?: number;
	columnNumber?: number;
	url?: string;
	executionContextId?: number;
	timestamp?: number;
}

export interface RealmAdapter {
	evaluate(
		expression: string,
		options?: { contextId?: number; awaitPromise?: boolean },
	): unknown | Promise<unknown>;
	getProperties?(
		target: unknown,
		options?: { ownProperties?: boolean; accessorPropertiesOnly?: boolean },
	): Array<{
		name: string;
		value: unknown;
		writable?: boolean;
		configurable?: boolean;
		enumerable?: boolean;
	}>;
	subscribeConsole?(listener: (event: RealmConsoleEvent) => void): () => void;
	subscribeException?(
		listener: (event: RealmExceptionEvent) => void,
	): () => void;
}

export interface CDPFrame {
	id: string;
	parentId?: string;
	loaderId?: string;
	name?: string;
	url: string;
	securityOrigin: string;
	mimeType: string;
}

export interface CDPFrameTree {
	frame: CDPFrame;
	childFrames?: CDPFrameTree[];
}

export interface PageAdapter {
	navigate(
		url: string,
		options?: { referrer?: string; transitionType?: string },
	):
		| { frameId: string; loaderId?: string; errorText?: string }
		| Promise<{ frameId: string; loaderId?: string; errorText?: string }>;
	reload(options?: {
		ignoreCache?: boolean;
		scriptToEvaluateOnLoad?: string;
	}): void | Promise<void>;
	getFrameTree(): CDPFrameTree | Promise<CDPFrameTree>;
}

export interface CDPStorageCookie {
	name: string;
	value: string;
	domain?: string;
	path?: string;
	url?: string;
	expires?: number;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface StorageAdapter {
	getCookies(options?: {
		browserContextId?: string;
		urls?: string[];
	}): CDPStorageCookie[] | Promise<CDPStorageCookie[]>;
	setCookie(cookie: CDPStorageCookie): boolean | void | Promise<boolean | void>;
	clearDataForOrigin(
		origin: string,
		storageTypes: string,
	): void | Promise<void>;
}

export interface CDPRemoteObject {
	type:
		| 'object'
		| 'function'
		| 'undefined'
		| 'string'
		| 'number'
		| 'boolean'
		| 'symbol'
		| 'bigint';
	subtype?:
		'array' | 'null' | 'regexp' | 'date' | 'map' | 'set' | 'error' | 'promise';
	className?: string;
	value?: unknown;
	unserializableValue?: string;
	description?: string;
	objectId?: string;
}

export interface CDPExceptionDetails {
	exceptionId: number;
	text: string;
	lineNumber: number;
	columnNumber: number;
	url?: string;
	executionContextId?: number;
	exception?: CDPRemoteObject;
}

export interface NetworkRuntimeAdapters {
	network?: NetworkControllerAdapter;
	realm?: RealmAdapter;
	page?: PageAdapter;
	storage?: StorageAdapter;
}

export interface NetworkRuntimeOptions {
	targetId?: string;
	sessionId?: string;
	maxCachedBodies?: number;
}

export interface NetworkRuntimeRegistration {
	network?: CDPDomainModule;
	runtime?: CDPDomainModule;
	page?: CDPDomainModule;
	storage?: CDPDomainModule;
	emitNetworkEvent: (event: NetworkLifecycleEvent) => void;
	emitConsoleEvent: (event: RealmConsoleEvent) => void;
	emitExceptionEvent: (event: RealmExceptionEvent) => void;
	dispose: () => void;
}

function nowSeconds(): number {
	return Date.now() / 1000;
}

export function registerNetworkRuntimeDomains(
	bridge: CDPBridge,
	adapters: NetworkRuntimeAdapters,
	options: NetworkRuntimeOptions = {},
): NetworkRuntimeRegistration {
	let disposed = false;
	let networkEnabled = false;
	let runtimeEnabled = false;
	let pageEnabled = false;

	const rawMaxCachedBodies = options.maxCachedBodies;
	const maxCachedBodies =
		typeof rawMaxCachedBodies === 'number' &&
		Number.isFinite(rawMaxCachedBodies) &&
		rawMaxCachedBodies > 0
			? Math.floor(rawMaxCachedBodies)
			: 256;
	const cachedBodies = new Map<string, NetworkResponseBody>();

	const maxRemoteObjects = 2048;
	let nextObjectSeq = 1;
	let nextExceptionSeq = 1;
	const remoteObjects = new Map<string, { value: unknown; group?: string }>();

	const storeRemoteObject = (value: unknown, group?: string): string => {
		if (remoteObjects.size >= maxRemoteObjects) {
			let evicted = 0;
			const batch = Math.max(1, maxRemoteObjects >> 3);
			for (const oldest of remoteObjects.keys()) {
				remoteObjects.delete(oldest);
				if (++evicted >= batch) break;
			}
		}
		const objectId = `stomp-obj-${nextObjectSeq++}`;
		remoteObjects.set(objectId, { value, group });
		return objectId;
	};

	const safeFormatError = (err: unknown): string => {
		try {
			if (err instanceof Error) {
				return String(err.message);
			}
			return String(err);
		} catch {
			return 'Unserializable error';
		}
	};

	const cacheBody = (requestId: string, body: NetworkResponseBody) => {
		if (cachedBodies.size >= maxCachedBodies && !cachedBodies.has(requestId)) {
			let evicted = 0;
			const batch = Math.max(1, maxCachedBodies >> 3);
			for (const oldest of cachedBodies.keys()) {
				cachedBodies.delete(oldest);
				if (++evicted >= batch) break;
			}
		}
		cachedBodies.set(requestId, body);
	};

	const toRemoteObject = (
		value: unknown,
		returnByValue = false,
		objectGroup?: string,
	): CDPRemoteObject => {
		if (value === undefined) {
			return { type: 'undefined' };
		}
		if (value === null) {
			return { type: 'object', subtype: 'null', value: null };
		}
		const t = typeof value;
		if (t === 'boolean' || t === 'string') {
			return { type: t, value };
		}
		if (t === 'number') {
			if (Number.isNaN(value)) {
				return {
					type: 'number',
					unserializableValue: 'NaN',
					description: 'NaN',
				};
			}
			if (value === Infinity) {
				return {
					type: 'number',
					unserializableValue: 'Infinity',
					description: 'Infinity',
				};
			}
			if (value === -Infinity) {
				return {
					type: 'number',
					unserializableValue: '-Infinity',
					description: '-Infinity',
				};
			}
			if (Object.is(value, -0)) {
				return { type: 'number', unserializableValue: '-0', description: '-0' };
			}
			return { type: 'number', value, description: String(value) };
		}
		if (t === 'bigint') {
			return {
				type: 'bigint',
				unserializableValue: `${value}n`,
				description: `${value}n`,
			};
		}
		if (t === 'symbol') {
			return { type: 'symbol', description: String(value) };
		}
		if (t === 'function') {
			const objectId = storeRemoteObject(value, objectGroup);
			let description = 'function () { [native code] }';
			try {
				description = Function.prototype.toString.call(value);
			} catch {
				// Revoked proxy or exotic callable.
			}
			return {
				type: 'function',
				className: 'Function',
				description,
				objectId,
			};
		}

		// Object types (guard all property/prototype reads against Proxy traps and throwing getters).
		const obj = value as Record<string, unknown>;
		let subtype: CDPRemoteObject['subtype'];
		let isArr = false;
		let isErr = false;
		try {
			isArr = Array.isArray(obj);
			if (isArr) subtype = 'array';
			else if (obj instanceof RegExp) subtype = 'regexp';
			else if (obj instanceof Date) subtype = 'date';
			else if (obj instanceof Map) subtype = 'map';
			else if (obj instanceof Set) subtype = 'set';
			else if (obj instanceof Error) {
				isErr = true;
				subtype = 'error';
			}
		} catch {
			// Ignore Proxy getPrototypeOf / Symbol.hasInstance traps.
		}
		if (!subtype) {
			try {
				if (typeof obj.then === 'function') {
					subtype = 'promise';
				}
			} catch {
				// Ignore throwing `then` getter traps.
			}
		}

		let className = 'Object';
		try {
			const ctor = obj.constructor as { name?: unknown } | undefined;
			if (ctor && typeof ctor.name === 'string' && ctor.name) {
				className = ctor.name;
			}
		} catch {
			// Ignore throwing `constructor` / `name` getter traps.
		}

		if (returnByValue) {
			try {
				const fast = clonePlainJson(obj, 0);
				const cloned =
					fast === NOT_PLAIN ? JSON.parse(JSON.stringify(obj)) : fast;
				const out: CDPRemoteObject = { type: 'object' };
				if (subtype) out.subtype = subtype;
				out.className = className;
				out.value = cloned;
				return out;
			} catch {
				// Fall through to remote object handle if value is not JSON-serializable.
			}
		}

		const objectId = storeRemoteObject(obj, objectGroup);
		let description = className;
		try {
			if (isErr) {
				const errObj = obj as unknown as Error;
				description =
					typeof errObj.stack === 'string'
						? errObj.stack
						: `${String(errObj.name)}: ${String(errObj.message)}`;
			} else if (isArr) {
				description = `Array(${(obj as unknown as unknown[]).length})`;
			}
		} catch {
			description = className;
		}
		const out: CDPRemoteObject = { type: 'object' };
		if (subtype) out.subtype = subtype;
		out.className = className;
		out.description = description;
		out.objectId = objectId;
		return out;
	};

	const emitNetworkEvent = (event: NetworkLifecycleEvent): void => {
		if (disposed) return;
		if (
			(event.type === 'responseReceived' || event.type === 'loadingFinished') &&
			typeof event.body === 'string'
		) {
			cacheBody(event.requestId, {
				body: event.body,
				base64Encoded: Boolean(event.base64Encoded),
			});
		}
		if (!networkEnabled) return;

		const ts = event.timestamp ?? nowSeconds();
		switch (event.type) {
			case 'requestWillBeSent': {
				const request: Record<string, unknown> = {
					url: event.url,
					method: event.method,
					headers: event.headers ?? {},
				};
				if (event.postData !== undefined) {
					request.postData = event.postData;
					request.hasPostData = true;
				}
				const payload: Record<string, unknown> = {
					requestId: event.requestId,
					loaderId: event.loaderId ?? event.requestId,
					documentURL: event.documentURL ?? event.url,
					initiator: { type: 'other' },
					request,
					timestamp: ts,
					wallTime: event.wallTime ?? ts,
					type: event.resourceType ?? 'Fetch',
				};
				if (event.holyWisp) payload.holyWisp = event.holyWisp;
				bridge.emitTargetEvent(
					options.targetId,
					'Network.requestWillBeSent',
					payload,
					options.sessionId,
				);
				break;
			}
			case 'responseReceived': {
				const response: Record<string, unknown> = {
					url: event.url,
					status: event.status,
					statusText: event.statusText ?? '',
					headers: event.headers ?? {},
					mimeType: event.mimeType ?? 'application/octet-stream',
					protocol:
						event.protocol ??
						(event.holyWisp ? event.holyWisp.transport : 'h2'),
					encodedDataLength: event.encodedDataLength ?? 0,
				};
				if (event.holyWisp) response.holyWisp = event.holyWisp;
				const payload: Record<string, unknown> = {
					requestId: event.requestId,
					loaderId: event.loaderId ?? event.requestId,
					timestamp: ts,
					type: event.resourceType ?? 'Fetch',
					response,
				};
				if (event.holyWisp) payload.holyWisp = event.holyWisp;
				bridge.emitTargetEvent(
					options.targetId,
					'Network.responseReceived',
					payload,
					options.sessionId,
				);
				break;
			}
			case 'loadingFinished': {
				const payload: Record<string, unknown> = {
					requestId: event.requestId,
					timestamp: ts,
					encodedDataLength: event.encodedDataLength ?? 0,
				};
				if (event.holyWisp) payload.holyWisp = event.holyWisp;
				bridge.emitTargetEvent(
					options.targetId,
					'Network.loadingFinished',
					payload,
					options.sessionId,
				);
				break;
			}
			case 'loadingFailed': {
				const payload: Record<string, unknown> = {
					requestId: event.requestId,
					timestamp: ts,
					type: event.resourceType ?? 'Fetch',
					errorText: event.errorText,
					canceled: Boolean(event.canceled),
				};
				if (event.holyWisp) payload.holyWisp = event.holyWisp;
				bridge.emitTargetEvent(
					options.targetId,
					'Network.loadingFailed',
					payload,
					options.sessionId,
				);
				break;
			}
		}
	};

	const emitConsoleEvent = (event: RealmConsoleEvent): void => {
		if (disposed || !runtimeEnabled) return;
		bridge.emitTargetEvent(
			options.targetId,
			'Runtime.consoleAPICalled',
			{
				type: event.type,
				args: event.args.map((arg) => toRemoteObject(arg, false)),
				executionContextId: event.executionContextId ?? 1,
				timestamp: event.timestamp ?? nowSeconds(),
			},
			options.sessionId,
		);
	};

	const emitExceptionEvent = (event: RealmExceptionEvent): void => {
		if (disposed || !runtimeEnabled) return;
		const details: CDPExceptionDetails = {
			exceptionId: nextExceptionSeq++,
			text: event.text,
			lineNumber: event.lineNumber ?? 0,
			columnNumber: event.columnNumber ?? 0,
		};
		if (event.url !== undefined) details.url = event.url;
		details.executionContextId = event.executionContextId ?? 1;
		if (event.exception !== undefined)
			details.exception = toRemoteObject(event.exception, false);
		bridge.emitTargetEvent(
			options.targetId,
			'Runtime.exceptionThrown',
			{
				timestamp: event.timestamp ?? nowSeconds(),
				exceptionDetails: details,
			},
			options.sessionId,
		);
	};

	const unsubscribers: Array<() => void> = [];
	const unregisterCallbacks: Array<() => void> = [];

	let network: CDPDomainModule | undefined;
	if (adapters.network) {
		const netAdapter = adapters.network;
		if (netAdapter.subscribe) {
			unsubscribers.push(netAdapter.subscribe(emitNetworkEvent));
		}
		network = {
			name: 'Network',
			methods: {
				enable: () => {
					networkEnabled = true;
					return {};
				},
				disable: () => {
					networkEnabled = false;
					return {};
				},
				getResponseBody: async (params) => {
					const requestId = params.requestId;
					if (typeof requestId !== 'string' || !requestId) {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							'Network.getResponseBody requires a string requestId',
						);
					}
					if (netAdapter.getResponseBody) {
						const direct = await netAdapter.getResponseBody(requestId);
						if (direct) {
							return {
								body: direct.body,
								base64Encoded: Boolean(direct.base64Encoded),
							};
						}
					}
					const cached = cachedBodies.get(requestId);
					if (cached) {
						return {
							body: cached.body,
							base64Encoded: cached.base64Encoded,
						};
					}
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						`No response body found for requestId: ${requestId}`,
					);
				},
			},
		};
		unregisterCallbacks.push(
			bridge.registerDomain(
				'Network',
				{ ...network, dispose: () => dispose() },
				options.targetId,
			),
		);
	}

	let runtime: CDPDomainModule | undefined;
	if (adapters.realm) {
		const realmAdapter = adapters.realm;
		if (realmAdapter.subscribeConsole) {
			unsubscribers.push(realmAdapter.subscribeConsole(emitConsoleEvent));
		}
		if (realmAdapter.subscribeException) {
			unsubscribers.push(realmAdapter.subscribeException(emitExceptionEvent));
		}
		runtime = {
			name: 'Runtime',
			methods: {
				enable: () => {
					runtimeEnabled = true;
					return {};
				},
				disable: () => {
					runtimeEnabled = false;
					return {};
				},
				evaluate: async (params) => {
					const expression = params.expression;
					if (typeof expression !== 'string') {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							'Runtime.evaluate requires a string expression',
						);
					}
					const returnByValue = Boolean(params.returnByValue);
					const awaitPromise = Boolean(params.awaitPromise);
					const contextId = Number.isInteger(params.contextId)
						? (params.contextId as number)
						: undefined;
					const objectGroup =
						typeof params.objectGroup === 'string'
							? params.objectGroup
							: undefined;

					try {
						let value = realmAdapter.evaluate(expression, {
							contextId,
							awaitPromise,
						});
						if (
							awaitPromise &&
							value !== null &&
							(typeof value === 'object' || typeof value === 'function')
						) {
							let isThenable = false;
							try {
								isThenable =
									typeof (value as PromiseLike<unknown>).then === 'function';
							} catch {
								isThenable = false;
							}
							if (isThenable) {
								value = await (value as PromiseLike<unknown>);
							}
						}
						return {
							result: toRemoteObject(value, returnByValue, objectGroup),
						};
					} catch (err) {
						const message = safeFormatError(err);
						const exceptionObj = toRemoteObject(err, false, objectGroup);
						const exceptionDetails: CDPExceptionDetails = {
							exceptionId: nextExceptionSeq++,
							text: `Uncaught ${message}`,
							lineNumber: 0,
							columnNumber: 0,
							executionContextId: contextId ?? 1,
							exception: exceptionObj,
						};
						if (runtimeEnabled && !disposed) {
							bridge.emitTargetEvent(
								options.targetId,
								'Runtime.exceptionThrown',
								{
									timestamp: nowSeconds(),
									exceptionDetails,
								},
								options.sessionId,
							);
						}
						return {
							result: exceptionObj,
							exceptionDetails,
						};
					}
				},
				getProperties: (params) => {
					const objectId = params.objectId;
					if (typeof objectId !== 'string' || !objectId) {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							'Runtime.getProperties requires a string objectId',
						);
					}
					const entry = remoteObjects.get(objectId);
					if (!entry) {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							`Unknown objectId: ${objectId}`,
						);
					}
					const ownProperties = params.ownProperties !== false;
					const accessorPropertiesOnly = Boolean(params.accessorPropertiesOnly);

					if (realmAdapter.getProperties) {
						const customProps = realmAdapter.getProperties(entry.value, {
							ownProperties,
							accessorPropertiesOnly,
						});
						return {
							result: customProps.map((prop) => ({
								name: prop.name,
								value: toRemoteObject(prop.value, false, entry.group),
								writable: prop.writable ?? true,
								configurable: prop.configurable ?? true,
								enumerable: prop.enumerable ?? true,
								isOwn: true,
							})),
						};
					}

					const target = entry.value;
					if (
						target === null ||
						(typeof target !== 'object' && typeof target !== 'function')
					) {
						return { result: [] };
					}

					const keys: Iterable<string> = ownProperties
						? Object.getOwnPropertyNames(target)
						: (() => {
								const all = new Set<string>();
								let cur: object | null = target as object;
								while (cur && cur !== Object.prototype) {
									for (const key of Object.getOwnPropertyNames(cur)) {
										all.add(key);
									}
									cur = Object.getPrototypeOf(cur);
								}
								return all;
							})();

					const descriptors: Array<Record<string, unknown>> = [];
					for (const name of keys) {
						const desc = Object.getOwnPropertyDescriptor(target, name);
						const isAccessor = Boolean(desc && (desc.get || desc.set));
						if (accessorPropertiesOnly && !isAccessor) continue;
						let propVal: unknown;
						try {
							propVal = (target as Record<string, unknown>)[name];
						} catch {
							propVal = undefined;
						}
						descriptors.push({
							name,
							value: toRemoteObject(propVal, false, entry.group),
							writable: desc?.writable ?? true,
							configurable: desc?.configurable ?? true,
							enumerable: desc?.enumerable ?? true,
							isOwn: Object.prototype.hasOwnProperty.call(target, name),
						});
					}
					return { result: descriptors };
				},
				releaseObject: (params) => {
					if (typeof params.objectId === 'string') {
						remoteObjects.delete(params.objectId);
					}
					return {};
				},
				releaseObjectGroup: (params) => {
					const group = params.objectGroup;
					if (typeof group === 'string') {
						for (const entry of remoteObjects) {
							if (entry[1].group === group) {
								remoteObjects.delete(entry[0]);
							}
						}
					}
					return {};
				},
			},
		};
		unregisterCallbacks.push(
			bridge.registerDomain(
				'Runtime',
				{ ...runtime, dispose: () => dispose() },
				options.targetId,
			),
		);
	}

	let page: CDPDomainModule | undefined;
	if (adapters.page) {
		const pageAdapter = adapters.page;
		page = {
			name: 'Page',
			methods: {
				enable: () => {
					pageEnabled = true;
					return {};
				},
				disable: () => {
					pageEnabled = false;
					return {};
				},
				navigate: async (params, ctx) => {
					const url = params.url;
					if (typeof url !== 'string' || !url) {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							'Page.navigate requires a non-empty url string',
						);
					}
					const result = await pageAdapter.navigate(url, {
						referrer:
							typeof params.referrer === 'string' ? params.referrer : undefined,
						transitionType:
							typeof params.transitionType === 'string'
								? params.transitionType
								: undefined,
					});
					if (pageEnabled && !disposed) {
						let securityOrigin = '://';
						if (url.indexOf(':') !== -1) {
							const fast = fastCanonicalOrigin(url);
							if (fast !== null) {
								securityOrigin = fast;
							} else {
								try {
									securityOrigin = new URL(url).origin;
								} catch {
									// Keep fallback origin for non-standard URLs.
								}
							}
						}
						bridge.emitEvent(
							'Page.frameNavigated',
							{
								frame: {
									id: result.frameId,
									loaderId: result.loaderId ?? result.frameId,
									url,
									securityOrigin,
									mimeType: 'text/html',
								},
							},
							ctx.sessionId ?? options.sessionId,
						);
					}
					return result;
				},
				reload: async (params) => {
					await pageAdapter.reload({
						ignoreCache: Boolean(params.ignoreCache),
						scriptToEvaluateOnLoad:
							typeof params.scriptToEvaluateOnLoad === 'string'
								? params.scriptToEvaluateOnLoad
								: undefined,
					});
					return {};
				},
				getFrameTree: async () => {
					const frameTree = await pageAdapter.getFrameTree();
					return { frameTree };
				},
			},
		};
		unregisterCallbacks.push(
			bridge.registerDomain(
				'Page',
				{ ...page, dispose: () => dispose() },
				options.targetId,
			),
		);
	}

	let storage: CDPDomainModule | undefined;
	if (adapters.storage) {
		const storageAdapter = adapters.storage;
		storage = {
			name: 'Storage',
			methods: {
				getCookies: async (params) => {
					const cookies = await storageAdapter.getCookies({
						browserContextId:
							typeof params.browserContextId === 'string'
								? params.browserContextId
								: undefined,
						urls: Array.isArray(params.urls)
							? params.urls.filter((u): u is string => typeof u === 'string')
							: undefined,
					});
					return { cookies };
				},
				setCookies: async (params) => {
					const list = Array.isArray(params.cookies) ? params.cookies : [];
					for (const item of list) {
						if (!item || typeof item !== 'object') continue;
						const rawCookie = item as Record<string, unknown>;
						if (
							typeof rawCookie.name !== 'string' ||
							typeof rawCookie.value !== 'string'
						) {
							continue;
						}
						await storageAdapter.setCookie({
							name: rawCookie.name,
							value: rawCookie.value,
							domain:
								typeof rawCookie.domain === 'string'
									? rawCookie.domain
									: undefined,
							path:
								typeof rawCookie.path === 'string' ? rawCookie.path : undefined,
							url:
								typeof rawCookie.url === 'string' ? rawCookie.url : undefined,
							expires:
								typeof rawCookie.expires === 'number' &&
								Number.isFinite(rawCookie.expires)
									? rawCookie.expires
									: undefined,
							httpOnly:
								typeof rawCookie.httpOnly === 'boolean'
									? rawCookie.httpOnly
									: undefined,
							secure:
								typeof rawCookie.secure === 'boolean'
									? rawCookie.secure
									: undefined,
							sameSite:
								rawCookie.sameSite === 'Strict' ||
								rawCookie.sameSite === 'Lax' ||
								rawCookie.sameSite === 'None'
									? rawCookie.sameSite
									: undefined,
						});
					}
					return {};
				},
				setCookie: async (params) => {
					const rawCookie =
						params.cookie && typeof params.cookie === 'object'
							? (params.cookie as Record<string, unknown>)
							: params;
					if (
						typeof rawCookie.name !== 'string' ||
						typeof rawCookie.value !== 'string'
					) {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							'Storage.setCookie requires cookie name and value strings',
						);
					}
					const res = await storageAdapter.setCookie({
						name: rawCookie.name,
						value: rawCookie.value,
						domain:
							typeof rawCookie.domain === 'string'
								? rawCookie.domain
								: undefined,
						path:
							typeof rawCookie.path === 'string' ? rawCookie.path : undefined,
						url: typeof rawCookie.url === 'string' ? rawCookie.url : undefined,
						expires:
							typeof rawCookie.expires === 'number' &&
							Number.isFinite(rawCookie.expires)
								? rawCookie.expires
								: undefined,
						httpOnly:
							typeof rawCookie.httpOnly === 'boolean'
								? rawCookie.httpOnly
								: undefined,
						secure:
							typeof rawCookie.secure === 'boolean'
								? rawCookie.secure
								: undefined,
						sameSite:
							rawCookie.sameSite === 'Strict' ||
							rawCookie.sameSite === 'Lax' ||
							rawCookie.sameSite === 'None'
								? rawCookie.sameSite
								: undefined,
					});
					return { success: res !== false };
				},
				clearDataForOrigin: async (params) => {
					const origin = params.origin;
					const storageTypes = params.storageTypes;
					if (typeof origin !== 'string' || !origin) {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							'Storage.clearDataForOrigin requires a non-empty origin',
						);
					}
					await storageAdapter.clearDataForOrigin(
						origin,
						typeof storageTypes === 'string' ? storageTypes : 'all',
					);
					return {};
				},
			},
		};
		unregisterCallbacks.push(
			bridge.registerDomain(
				'Storage',
				{ ...storage, dispose: () => dispose() },
				options.targetId,
			),
		);
	}

	const dispose = () => {
		if (disposed) return;
		disposed = true;
		networkEnabled = false;
		runtimeEnabled = false;
		pageEnabled = false;
		for (const unsub of unsubscribers) {
			try {
				unsub();
			} catch {
				// Ignore teardown errors.
			}
		}
		unsubscribers.length = 0;
		cachedBodies.clear();
		remoteObjects.clear();
		for (const unreg of unregisterCallbacks) {
			unreg();
		}
		unregisterCallbacks.length = 0;
	};

	if (network) network.dispose = dispose;
	if (runtime) runtime.dispose = dispose;
	if (page) page.dispose = dispose;
	if (storage) storage.dispose = dispose;

	return {
		network,
		runtime,
		page,
		storage,
		emitNetworkEvent,
		emitConsoleEvent,
		emitExceptionEvent,
		dispose,
	};
}
