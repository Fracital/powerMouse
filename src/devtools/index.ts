// Tree-shakeable entrypoint for the Stomp Chrome DevTools Protocol bridge.
// Importing this module executes zero timers, workers, or global mutations.

import { CDPBridge, type CDPBridgeOptions } from './CDPBridge';
import {
	registerDomCssDomains,
	type DomCssRegistration,
	type VirtualDocumentAdapter,
} from './domains/domCss';
import {
	registerExtensionsDomain,
	type ExtensionManagerAdapter,
	type ExtensionsDomainRegistration,
} from './domains/extensions';
import {
	registerNetworkRuntimeDomains,
	type NetworkRuntimeAdapters,
	type NetworkRuntimeRegistration,
} from './domains/networkRuntime';
import {
	registerServiceWorkerDomain,
	type ServiceWorkerDomainRegistration,
	type ServiceWorkerRegistryAdapter,
} from './domains/serviceWorker';

export {
	CDP_ERROR_CODES,
	CDPBridge,
	CDPProtocolError,
	type CDPBridgeOptions,
	type CDPDomainHandlerMap,
	type CDPDomainModule,
	type CDPErrorObject,
	type CDPEvent,
	type CDPMessage,
	type CDPMethodContext,
	type CDPMethodHandler,
	type CDPRequest,
	type CDPRequestId,
	type CDPResponse,
	type CDPSessionInfo,
	type CDPTargetInfo,
	type CDPTargetRegistration,
	type CDPTargetType,
	type CDPTransport,
	type MessagePortLike,
	type WebSocketLike,
} from './CDPBridge';

export {
	registerDomCssDomains,
	type CDPCSSProperty,
	type CDPCSSStyle,
	type CDPNode,
	type CDPSourceRange,
	type CDPStyleDeclarationEdit,
	type DomCssDomainOptions,
	type DomCssRegistration,
	type VirtualCSSRuleAdapter,
	type VirtualDocumentAdapter,
	type VirtualDocumentMutationEvent,
	type VirtualNodeAdapter,
	type VirtualStyleSheetAdapter,
} from './domains/domCss';

export {
	registerNetworkRuntimeDomains,
	type CDPExceptionDetails,
	type CDPFrame,
	type CDPFrameTree,
	type CDPRemoteObject,
	type CDPStorageCookie,
	type HolyWispStreamMetadata,
	type NetworkControllerAdapter,
	type NetworkLifecycleEvent,
	type NetworkResponseBody,
	type NetworkRuntimeAdapters,
	type NetworkRuntimeOptions,
	type NetworkRuntimeRegistration,
	type PageAdapter,
	type RealmAdapter,
	type RealmConsoleEvent,
	type RealmExceptionEvent,
	type StorageAdapter,
} from './domains/networkRuntime';

export {
	registerServiceWorkerDomain,
	type ServiceWorkerDomainOptions,
	type ServiceWorkerDomainRegistration,
	type ServiceWorkerFetchLogEntry,
	type ServiceWorkerRegistryAdapter,
	type ServiceWorkerRegistryEvent,
	type VirtualServiceWorkerRegistration,
	type VirtualServiceWorkerVersion,
	type VirtualWorkerRunningStatus,
	type VirtualWorkerStatus,
} from './domains/serviceWorker';

export {
	registerExtensionsDomain,
	type ExtensionLogEntry,
	type ExtensionManagerAdapter,
	type ExtensionManagerEvent,
	type ExtensionPermissionsInfo,
	type ExtensionPopupInfo,
	type ExtensionsDomainOptions,
	type ExtensionsDomainRegistration,
	type ExtensionSummaryAdapter,
} from './domains/extensions';

export interface StompCDPAdapters extends NetworkRuntimeAdapters {
	document?: VirtualDocumentAdapter;
	serviceWorkers?: ServiceWorkerRegistryAdapter;
	extensions?: ExtensionManagerAdapter;
}

export interface StompCDPBundle {
	bridge: CDPBridge;
	domCss?: DomCssRegistration;
	networkRuntime?: NetworkRuntimeRegistration;
	serviceWorker?: ServiceWorkerDomainRegistration;
	extensions?: ExtensionsDomainRegistration;
	dispose: () => void;
}

export function createStompCDPBridge(
	adapters: StompCDPAdapters = {},
	options: CDPBridgeOptions & { targetId?: string; sessionId?: string } = {},
): StompCDPBundle {
	const bridge = new CDPBridge(options);
	if (options.targetId) {
		bridge.registerTarget({ targetId: options.targetId, type: 'page' });
	}
	const domainOpts = {
		targetId: options.targetId,
		sessionId: options.sessionId,
	};

	const domCss = adapters.document
		? registerDomCssDomains(bridge, adapters.document, domainOpts)
		: undefined;

	const networkRuntime =
		adapters.network || adapters.realm || adapters.page || adapters.storage
			? registerNetworkRuntimeDomains(bridge, adapters, domainOpts)
			: undefined;

	const serviceWorker = adapters.serviceWorkers
		? registerServiceWorkerDomain(bridge, adapters.serviceWorkers, domainOpts)
		: undefined;

	const extensions = adapters.extensions
		? registerExtensionsDomain(bridge, adapters.extensions, domainOpts)
		: undefined;

	const dispose = () => {
		domCss?.dispose();
		networkRuntime?.dispose();
		serviceWorker?.dispose();
		extensions?.dispose();
		bridge.dispose();
	};

	return {
		bridge,
		domCss,
		networkRuntime,
		serviceWorker,
		extensions,
		dispose,
	};
}
