// CDP Extensions.* domain for inspecting powerMouse extensions.
// Uses a structural ExtensionManagerAdapter aligned with src/extensions/types.ts
// so src/devtools/ has zero hard coupling to src/controller/extensions.ts.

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

export interface ExtensionSummaryAdapter {
	id: string;
	name: string;
	version?: string;
	manifestVersion?: number;
	enabled: boolean;
	type?: 'extension' | 'theme';
	description?: string;
	permissions?: string[];
	optionalPermissions?: string[];
	hostPermissions?: string[];
	requestedHosts?: string[];
	background?: 'none' | 'page' | 'service_worker';
	hasAction?: boolean;
	optionsUrl?: string | null;
	errorCount?: number;
	warnings?: string[];
	siteAccess?: Record<string, unknown>;
}

export interface ExtensionPermissionsInfo {
	permissions: string[];
	hostPermissions: string[];
	optionalPermissions?: string[];
	requestedHosts?: string[];
	siteAccess?: Record<string, unknown>;
}

export interface ExtensionLogEntry {
	extensionId: string;
	level: 'log' | 'info' | 'warn' | 'error' | 'debug';
	source: 'background' | 'popup' | 'content' | 'manifest' | string;
	message: string;
	timestamp: number;
	contextUrl?: string;
	stackTrace?: Array<{
		url: string;
		lineNumber: number;
		columnNumber: number;
		functionName: string;
	}>;
}

export interface ExtensionPopupInfo {
	extensionId: string;
	opened: boolean;
	popupUrl: string | null;
	width?: number;
	height?: number;
}

export type ExtensionManagerEvent =
	| { type: 'extensionUpdated'; extension: ExtensionSummaryAdapter }
	| { type: 'extensionRemoved'; extensionId: string }
	| { type: 'backgroundLog'; entry: ExtensionLogEntry };

export interface ExtensionManagerAdapter {
	list(): ExtensionSummaryAdapter[] | Promise<ExtensionSummaryAdapter[]>;
	get?(
		extensionId: string,
	):
		| ExtensionSummaryAdapter
		| null
		| undefined
		| Promise<ExtensionSummaryAdapter | null | undefined>;
	setEnabled(
		extensionId: string,
		enabled: boolean,
	): void | boolean | Promise<void | boolean>;
	getPermissions?(
		extensionId: string,
	): ExtensionPermissionsInfo | Promise<ExtensionPermissionsInfo>;
	reload(
		extensionId: string,
	):
		| { reloaded?: boolean; version?: string }
		| void
		| Promise<{ reloaded?: boolean; version?: string } | void>;
	evaluateInRealm(
		extensionId: string,
		expression: string,
		options?: {
			context?: 'background' | 'popup' | 'options' | string;
			awaitPromise?: boolean;
		},
	): unknown | Promise<unknown>;
	openPopup?(
		extensionId: string,
		tabId?: number,
	):
		| ExtensionPopupInfo
		| { url?: string | null; width?: number; height?: number }
		| null
		| Promise<
				| ExtensionPopupInfo
				| { url?: string | null; width?: number; height?: number }
				| null
		  >;
	getBackgroundLogs?(
		extensionId: string,
		limit?: number,
	): ExtensionLogEntry[] | Promise<ExtensionLogEntry[]>;
	subscribe?(listener: (event: ExtensionManagerEvent) => void): () => void;
}

export interface ExtensionsDomainOptions {
	targetId?: string;
	sessionId?: string;
	maxLogsPerExtension?: number;
}

export interface ExtensionsDomainRegistration {
	extensions: CDPDomainModule;
	notifyEvent: (event: ExtensionManagerEvent) => void;
	dispose: () => void;
}

function serializeEvalResult(value: unknown, returnByValue: boolean) {
	if (value === undefined) return { type: 'undefined' };
	if (value === null) return { type: 'object', subtype: 'null', value: null };
	const t = typeof value;
	if (t === 'number') {
		if (Number.isNaN(value)) {
			return { type: 'number', unserializableValue: 'NaN', description: 'NaN' };
		}
		if (Object.is(value, -0)) {
			return { type: 'number', unserializableValue: '-0', description: '-0' };
		}
		if (!Number.isFinite(value)) {
			const s = value === Infinity ? 'Infinity' : '-Infinity';
			return { type: 'number', unserializableValue: s, description: s };
		}
		return { type: 'number', value, description: String(value) };
	}
	if (t === 'boolean' || t === 'string') {
		return { type: t, value, description: String(value) };
	}
	if (t === 'bigint') {
		return {
			type: 'bigint',
			unserializableValue: `${value}n`,
			description: `${value}n`,
		};
	}
	if (t === 'function') {
		return {
			type: 'function',
			description: Function.prototype.toString.call(value),
		};
	}
	if (returnByValue) {
		try {
			const fast = clonePlainJson(value, 0);
			return {
				type: 'object',
				value: fast === NOT_PLAIN ? JSON.parse(JSON.stringify(value)) : fast,
			};
		} catch {
			// Fall back to string description for non-JSON values.
		}
	}
	return {
		type: 'object',
		description:
			value instanceof Error
				? (value.stack ?? `${value.name}: ${value.message}`)
				: Object.prototype.toString.call(value),
	};
}

function formatExtensionInfo(ext: ExtensionSummaryAdapter) {
	return {
		id: ext.id,
		name: ext.name,
		version: ext.version ?? '0.0.0',
		manifestVersion: ext.manifestVersion ?? 3,
		enabled: ext.enabled,
		type: ext.type ?? 'extension',
		description: ext.description ?? '',
		permissions: ext.permissions ? ext.permissions.slice() : [],
		hostPermissions: ext.hostPermissions ? ext.hostPermissions.slice() : [],
		background: ext.background ?? 'none',
		hasAction: Boolean(ext.hasAction),
		optionsUrl: ext.optionsUrl ?? null,
		errorCount: ext.errorCount ?? 0,
		warnings: ext.warnings ? ext.warnings.slice() : [],
	};
}

export function registerExtensionsDomain(
	bridge: CDPBridge,
	manager: ExtensionManagerAdapter,
	options: ExtensionsDomainOptions = {},
): ExtensionsDomainRegistration {
	let enabled = false;
	let disposed = false;
	const rawMaxLogs = options.maxLogsPerExtension;
	const maxLogs =
		typeof rawMaxLogs === 'number' &&
		Number.isFinite(rawMaxLogs) &&
		rawMaxLogs > 0
			? Math.floor(rawMaxLogs)
			: 200;
	const bufferedLogs = new Map<string, ExtensionLogEntry[]>();

	const recordLog = (entry: ExtensionLogEntry) => {
		let list = bufferedLogs.get(entry.extensionId);
		if (!list) {
			list = [];
			bufferedLogs.set(entry.extensionId, list);
		}
		list.push(entry);
		if (list.length > maxLogs) {
			list.splice(0, list.length - maxLogs);
		}
	};

	const findExtension = async (
		extensionId: string,
	): Promise<ExtensionSummaryAdapter | null> => {
		if (manager.get) {
			const direct = await manager.get(extensionId);
			if (direct) return direct;
		}
		const all = await manager.list();
		return all.find((ext) => ext.id === extensionId) ?? null;
	};

	const requireExtensionId = (
		params: Record<string, unknown>,
		methodName: string,
	): string => {
		const id = params.extensionId;
		if (typeof id !== 'string' || !id) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				`${methodName} requires a non-empty string extensionId`,
			);
		}
		return id;
	};

	const notifyEvent = (event: ExtensionManagerEvent): void => {
		if (disposed) return;
		if (event.type === 'backgroundLog') {
			recordLog(event.entry);
		}
		if (!enabled) return;

		switch (event.type) {
			case 'extensionUpdated':
				bridge.emitEvent(
					'Extensions.extensionUpdated',
					{ extension: formatExtensionInfo(event.extension) },
					options.sessionId,
				);
				break;
			case 'extensionRemoved':
				bridge.emitEvent(
					'Extensions.extensionRemoved',
					{ extensionId: event.extensionId },
					options.sessionId,
				);
				break;
			case 'backgroundLog':
				bridge.emitEvent(
					'Extensions.backgroundLogAdded',
					{ entry: { ...event.entry } },
					options.sessionId,
				);
				break;
		}
	};

	const unsubscribeManager = manager.subscribe
		? manager.subscribe(notifyEvent)
		: undefined;

	const extensions: CDPDomainModule = {
		name: 'Extensions',
		methods: {
			enable: () => {
				enabled = true;
				return {};
			},
			disable: () => {
				enabled = false;
				return {};
			},
			listExtensions: async () => {
				const list = await manager.list();
				return {
					extensions: list.map(formatExtensionInfo),
				};
			},
			setEnabled: async (params, ctx) => {
				const extensionId = requireExtensionId(params, 'Extensions.setEnabled');
				if (typeof params.enabled !== 'boolean') {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'Extensions.setEnabled requires a boolean enabled flag',
					);
				}
				const ext = await findExtension(extensionId);
				if (!ext) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						`Extension not found: ${extensionId}`,
					);
				}
				await manager.setEnabled(extensionId, params.enabled);
				const updated = (await findExtension(extensionId)) ?? {
					...ext,
					enabled: params.enabled,
				};
				if (enabled && !disposed && !manager.subscribe) {
					bridge.emitEvent(
						'Extensions.extensionUpdated',
						{ extension: formatExtensionInfo(updated) },
						ctx.sessionId ?? options.sessionId,
					);
				}
				return {
					extensionId,
					enabled: updated.enabled,
				};
			},
			getPermissions: async (params) => {
				const extensionId = requireExtensionId(
					params,
					'Extensions.getPermissions',
				);
				if (manager.getPermissions) {
					const perms = await manager.getPermissions(extensionId);
					const out: Record<string, unknown> = {
						extensionId,
						permissions: perms.permissions.slice(),
						hostPermissions: perms.hostPermissions.slice(),
					};
					if (perms.optionalPermissions) {
						out.optionalPermissions = perms.optionalPermissions.slice();
					}
					if (perms.requestedHosts) {
						out.requestedHosts = perms.requestedHosts.slice();
					}
					if (perms.siteAccess) {
						out.siteAccess = { ...perms.siteAccess };
					}
					return out;
				}
				const ext = await findExtension(extensionId);
				if (!ext) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						`Extension not found: ${extensionId}`,
					);
				}
				const out: Record<string, unknown> = {
					extensionId,
					permissions: ext.permissions ? ext.permissions.slice() : [],
					hostPermissions: ext.hostPermissions
						? ext.hostPermissions.slice()
						: [],
				};
				if (ext.optionalPermissions) {
					out.optionalPermissions = ext.optionalPermissions.slice();
				}
				if (ext.requestedHosts) {
					out.requestedHosts = ext.requestedHosts.slice();
				}
				if (ext.siteAccess) {
					out.siteAccess = { ...ext.siteAccess };
				}
				return out;
			},
			reloadExtension: async (params) => {
				const extensionId = requireExtensionId(
					params,
					'Extensions.reloadExtension',
				);
				const ext = await findExtension(extensionId);
				if (!ext) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						`Extension not found: ${extensionId}`,
					);
				}
				const res = await manager.reload(extensionId);
				const out: {
					extensionId: string;
					reloaded: boolean;
					version?: string;
				} = {
					extensionId,
					reloaded: res?.reloaded ?? true,
				};
				const version = res?.version ?? ext.version;
				if (version !== undefined) out.version = version;
				return out;
			},
			evaluateInExtensionRealm: async (params) => {
				const extensionId = requireExtensionId(
					params,
					'Extensions.evaluateInExtensionRealm',
				);
				const expression = params.expression;
				if (typeof expression !== 'string') {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'Extensions.evaluateInExtensionRealm requires a string expression',
					);
				}
				const context =
					typeof params.context === 'string' ? params.context : 'background';
				const returnByValue = Boolean(params.returnByValue);
				const awaitPromise = Boolean(params.awaitPromise);
				try {
					let value = manager.evaluateInRealm(extensionId, expression, {
						context,
						awaitPromise,
					});
					if (
						awaitPromise &&
						value !== null &&
						(typeof value === 'object' || typeof value === 'function') &&
						typeof (value as PromiseLike<unknown>).then === 'function'
					) {
						value = await (value as PromiseLike<unknown>);
					}
					return {
						result: serializeEvalResult(value, returnByValue),
					};
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					return {
						result: serializeEvalResult(err, false),
						exceptionDetails: {
							text: `Uncaught ${message}`,
							extensionId,
							context,
						},
					};
				}
			},
			openPopup: async (params) => {
				const extensionId = requireExtensionId(params, 'Extensions.openPopup');
				const tabId = Number.isInteger(params.tabId)
					? (params.tabId as number)
					: undefined;
				if (!manager.openPopup) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.METHOD_NOT_FOUND,
						'Extension manager does not support openPopup',
					);
				}
				const res = await manager.openPopup(extensionId, tabId);
				if (!res) {
					return {
						extensionId,
						opened: false,
						popupUrl: null,
					};
				}
				if ('opened' in res) {
					return { ...res };
				}
				const out: Record<string, unknown> = {
					extensionId,
					opened: Boolean(res.url),
					popupUrl: res.url ?? null,
				};
				if (res.width !== undefined) out.width = res.width;
				if (res.height !== undefined) out.height = res.height;
				return out;
			},
			getBackgroundLogs: async (params) => {
				const extensionId = requireExtensionId(
					params,
					'Extensions.getBackgroundLogs',
				);
				const limit =
					typeof params.limit === 'number' &&
					Number.isFinite(params.limit) &&
					params.limit >= 1
						? Math.floor(params.limit)
						: undefined;
				if (manager.getBackgroundLogs) {
					const logs = await manager.getBackgroundLogs(extensionId, limit);
					return { extensionId, logs };
				}
				const list = bufferedLogs.get(extensionId) ?? [];
				const logs = limit !== undefined ? list.slice(-limit) : [...list];
				return { extensionId, logs };
			},
		},
	};

	const unregs: Array<() => void> = [];
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		enabled = false;
		unsubscribeManager?.();
		bufferedLogs.clear();
		for (const u of unregs.splice(0)) u();
	};
	extensions.dispose = dispose;

	unregs.push(
		bridge.registerDomain('Extensions', extensions, options.targetId),
	);

	return { extensions, notifyEvent, dispose };
}
