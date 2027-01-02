// CDP ServiceWorker.* domain backed by a structural ServiceWorkerRegistryAdapter.
// Aligns with STomp's emulated service worker lifecycle (docs/service-workers.md)
// without hard coupling to src/server/serviceWorkers.ts.

import {
	CDP_ERROR_CODES,
	CDPProtocolError,
	type CDPBridge,
	type CDPDomainModule,
} from '../CDPBridge';

export type VirtualWorkerRunningStatus =
	'stopped' | 'starting' | 'running' | 'stopping';

export type VirtualWorkerStatus =
	'new' | 'installing' | 'installed' | 'activating' | 'activated' | 'redundant';

export interface VirtualServiceWorkerVersion {
	versionId: string;
	registrationId: string;
	scriptURL: string;
	runningStatus: VirtualWorkerRunningStatus;
	status: VirtualWorkerStatus;
	controlledClients?: string[];
	targetId?: string;
	scriptLastModified?: number;
	scriptResponseTime?: number;
}

export interface VirtualServiceWorkerRegistration {
	registrationId: string;
	scopeURL: string;
	isDeleted?: boolean;
	updateViaCache?: 'imports' | 'all' | 'none';
	installing?: VirtualServiceWorkerVersion | null;
	waiting?: VirtualServiceWorkerVersion | null;
	active?: VirtualServiceWorkerVersion | null;
}

export interface ServiceWorkerFetchLogEntry {
	registrationId: string;
	versionId: string;
	scopeURL: string;
	requestId: string;
	url: string;
	method: string;
	outcome: 'responded' | 'fallback' | 'timeout' | 'error';
	status?: number;
	durationMs?: number;
	errorText?: string;
	timestamp: number;
}

export type ServiceWorkerRegistryEvent =
	| {
			type: 'registrationUpdated';
			registrations: VirtualServiceWorkerRegistration[];
	  }
	| {
			type: 'versionUpdated';
			versions: VirtualServiceWorkerVersion[];
	  }
	| {
			type: 'fetchIntercepted';
			entry: ServiceWorkerFetchLogEntry;
	  };

export interface ServiceWorkerRegistryAdapter {
	listRegistrations():
		| VirtualServiceWorkerRegistration[]
		| Promise<VirtualServiceWorkerRegistration[]>;
	listVersions?():
		VirtualServiceWorkerVersion[] | Promise<VirtualServiceWorkerVersion[]>;
	inspectWorker?(versionId: string):
		| {
				targetId: string;
				versionId: string;
				scriptURL?: string;
				status?: string;
		  }
		| Promise<{
				targetId: string;
				versionId: string;
				scriptURL?: string;
				status?: string;
		  }>;
	unregister(scopeURL: string): void | Promise<void>;
	skipWaiting(scopeURL: string): void | Promise<void>;
	updateRegistration(scopeURL: string): void | Promise<void>;
	deliverPushMessage(
		origin: string,
		registrationId: string,
		data: string,
	): void | Promise<void>;
	getFetchLog?(
		limit?: number,
	): ServiceWorkerFetchLogEntry[] | Promise<ServiceWorkerFetchLogEntry[]>;
	subscribe?(listener: (event: ServiceWorkerRegistryEvent) => void): () => void;
}

export interface ServiceWorkerDomainOptions {
	targetId?: string;
	sessionId?: string;
	maxFetchLogEntries?: number;
}

export interface ServiceWorkerDomainRegistration {
	serviceWorker: CDPDomainModule;
	notifyEvent: (event: ServiceWorkerRegistryEvent) => void;
	dispose: () => void;
}

function collectVersionsFromRegistrations(
	registrations: VirtualServiceWorkerRegistration[],
): VirtualServiceWorkerVersion[] {
	const versions: VirtualServiceWorkerVersion[] = [];
	const seen = new Set<string>();
	for (const reg of registrations) {
		for (const slot of [reg.installing, reg.waiting, reg.active]) {
			if (slot && !seen.has(slot.versionId)) {
				seen.add(slot.versionId);
				versions.push(slot);
			}
		}
	}
	return versions;
}

function toCDPRegistration(reg: VirtualServiceWorkerRegistration) {
	const out: Record<string, unknown> = {
		registrationId: reg.registrationId,
		scopeURL: reg.scopeURL,
		isDeleted: Boolean(reg.isDeleted),
	};
	if (reg.updateViaCache) out.updateViaCache = reg.updateViaCache;
	return out;
}

function toCDPVersion(ver: VirtualServiceWorkerVersion) {
	const out: Record<string, unknown> = {
		versionId: ver.versionId,
		registrationId: ver.registrationId,
		scriptURL: ver.scriptURL,
		runningStatus: ver.runningStatus,
		status: ver.status,
	};
	if (ver.controlledClients) {
		out.controlledClients = ver.controlledClients.slice();
	}
	if (ver.targetId) out.targetId = ver.targetId;
	if (ver.scriptLastModified !== undefined) {
		out.scriptLastModified = ver.scriptLastModified;
	}
	if (ver.scriptResponseTime !== undefined) {
		out.scriptResponseTime = ver.scriptResponseTime;
	}
	return out;
}

export function registerServiceWorkerDomain(
	bridge: CDPBridge,
	registry: ServiceWorkerRegistryAdapter,
	options: ServiceWorkerDomainOptions = {},
): ServiceWorkerDomainRegistration {
	let enabled = false;
	let disposed = false;
	const rawMaxFetchLogEntries = options.maxFetchLogEntries;
	const maxFetchLogEntries =
		typeof rawMaxFetchLogEntries === 'number' &&
		Number.isFinite(rawMaxFetchLogEntries) &&
		rawMaxFetchLogEntries > 0
			? Math.floor(rawMaxFetchLogEntries)
			: 200;
	const fetchLog: ServiceWorkerFetchLogEntry[] = [];

	const recordFetchLog = (entry: ServiceWorkerFetchLogEntry) => {
		fetchLog.push(entry);
		if (fetchLog.length > maxFetchLogEntries) {
			fetchLog.splice(0, fetchLog.length - maxFetchLogEntries);
		}
	};

	const notifyEvent = (event: ServiceWorkerRegistryEvent): void => {
		if (disposed) return;
		if (event.type === 'fetchIntercepted') {
			recordFetchLog(event.entry);
		}
		if (!enabled) return;

		switch (event.type) {
			case 'registrationUpdated':
				bridge.emitEvent(
					'ServiceWorker.workerRegistrationUpdated',
					{
						registrations: event.registrations.map(toCDPRegistration),
					},
					options.sessionId,
				);
				break;
			case 'versionUpdated':
				bridge.emitEvent(
					'ServiceWorker.workerVersionUpdated',
					{
						versions: event.versions.map(toCDPVersion),
					},
					options.sessionId,
				);
				break;
			case 'fetchIntercepted':
				bridge.emitEvent(
					'ServiceWorker.fetchIntercepted',
					{
						...event.entry,
					},
					options.sessionId,
				);
				break;
		}
	};

	const unsubscribeRegistry = registry.subscribe
		? registry.subscribe(notifyEvent)
		: undefined;

	const serviceWorker: CDPDomainModule = {
		name: 'ServiceWorker',
		methods: {
			enable: async (_params, ctx) => {
				enabled = true;
				const registrations = await registry.listRegistrations();
				const versions = registry.listVersions
					? await registry.listVersions()
					: collectVersionsFromRegistrations(registrations);
				if (!disposed && enabled) {
					bridge.emitEvent(
						'ServiceWorker.workerRegistrationUpdated',
						{
							registrations: registrations.map(toCDPRegistration),
						},
						ctx.sessionId ?? options.sessionId,
					);
					bridge.emitEvent(
						'ServiceWorker.workerVersionUpdated',
						{
							versions: versions.map(toCDPVersion),
						},
						ctx.sessionId ?? options.sessionId,
					);
				}
				return {};
			},
			disable: () => {
				enabled = false;
				return {};
			},
			inspectWorker: async (params) => {
				const versionId = params.versionId;
				if (typeof versionId !== 'string' || !versionId) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'ServiceWorker.inspectWorker requires a string versionId',
					);
				}
				if (registry.inspectWorker) {
					return await registry.inspectWorker(versionId);
				}
				const registrations = await registry.listRegistrations();
				const versions = registry.listVersions
					? await registry.listVersions()
					: collectVersionsFromRegistrations(registrations);
				const found = versions.find((v) => v.versionId === versionId);
				if (!found) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						`ServiceWorker version not found: ${versionId}`,
					);
				}
				const targetId = found.targetId ?? `sw-${found.versionId}`;
				const existingTargets = bridge.listTargets();
				if (!existingTargets.some((t) => t.targetId === targetId)) {
					bridge.registerTarget({
						targetId,
						type: 'service_worker',
						title: found.scriptURL,
						url: found.scriptURL,
						metadata: {
							versionId: found.versionId,
							registrationId: found.registrationId,
						},
					});
				}
				return {
					targetId,
					versionId: found.versionId,
					scriptURL: found.scriptURL,
					status: found.status,
				};
			},
			unregister: async (params) => {
				const scopeURL = params.scopeURL;
				if (typeof scopeURL !== 'string' || !scopeURL) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'ServiceWorker.unregister requires a string scopeURL',
					);
				}
				await registry.unregister(scopeURL);
				return {};
			},
			skipWaiting: async (params) => {
				const scopeURL = params.scopeURL;
				if (typeof scopeURL !== 'string' || !scopeURL) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'ServiceWorker.skipWaiting requires a string scopeURL',
					);
				}
				await registry.skipWaiting(scopeURL);
				return {};
			},
			updateRegistration: async (params) => {
				const scopeURL = params.scopeURL;
				if (typeof scopeURL !== 'string' || !scopeURL) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'ServiceWorker.updateRegistration requires a string scopeURL',
					);
				}
				await registry.updateRegistration(scopeURL);
				return {};
			},
			deliverPushMessage: async (params) => {
				const origin = params.origin;
				const registrationId = params.registrationId;
				const data = params.data;
				if (
					typeof origin !== 'string' ||
					!origin ||
					typeof registrationId !== 'string' ||
					!registrationId
				) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'ServiceWorker.deliverPushMessage requires origin and registrationId strings',
					);
				}
				await registry.deliverPushMessage(
					origin,
					registrationId,
					typeof data === 'string' ? data : '',
				);
				return {};
			},
			getFetchLog: async (params) => {
				const limit =
					typeof params.limit === 'number' &&
					Number.isFinite(params.limit) &&
					params.limit >= 1
						? Math.floor(params.limit)
						: undefined;
				if (registry.getFetchLog) {
					const entries = await registry.getFetchLog(limit);
					return { entries };
				}
				const entries =
					limit !== undefined ? fetchLog.slice(-limit) : fetchLog.slice();
				return { entries };
			},
		},
	};

	const unregs: Array<() => void> = [];
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		enabled = false;
		unsubscribeRegistry?.();
		fetchLog.length = 0;
		for (const u of unregs.splice(0)) u();
	};
	serviceWorker.dispose = dispose;

	unregs.push(
		bridge.registerDomain('ServiceWorker', serviceWorker, options.targetId),
	);

	return { serviceWorker, notifyEvent, dispose };
}
