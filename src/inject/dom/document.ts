import type { FpSurface } from '../../blocker/types';
import { FRAME_BRIDGE } from '../../config';
import { setDocumentShells } from '../../rewriteHTML';
import { codecParts } from '../../wasm/codec';
import { codecInstanceParts } from '../../wasm/codecInstanceStub';
import { accessFailureParts } from '../accessFailureParts';
import { cacheCallParts } from '../cacheCallParts';
import { createClientFactory } from '../Client';
import { idbSizeParts } from '../idbSizeParts';
import { legacyFileSystemParts } from '../legacyFileSystemParts';
import { mixedContentParts } from '../mixedContentParts';
import Module from '../Module';
import baseModules from '../modules';
import ProxyModule from '../modules/Proxy';
import { originFromParts } from '../originFromParts';
import { positionParts } from '../positionParts';
import { reportParts } from '../reportParts';
import { socketParts } from '../socketParts';
import { storageBucketParts } from '../storageBucketParts';
import { webTransportParts } from '../webTransportParts';
import { windowArrayParts } from '../windowArrayParts';
import { workerStartParts } from '../workerStartParts';
import DocumentClient from './Client';
import { deferred, heldPart } from './deferred';
import type { DeferredParts } from './deferredParts';
import AdblockModule from './modules/Adblock';
import AnchorModule from './modules/Anchor';
import AnimationFramesModule from './modules/AnimationFrames';
import AudioModule from './modules/Audio';
import BlobDocumentsModule from './modules/BlobDocuments';
import CalledModule from './modules/Called';
import CanvasTaintModule from './modules/CanvasTaint';
import ClientHintsModule from './modules/ClientHints';
import ContentSecurityModule from './modules/ContentSecurity';
import ContextModule from './modules/Context';
import { CookiesModule } from './modules/Cookies';
import CookieStoreModule from './modules/CookieStore';
import CredentialsModule from './modules/Credentials';
import CSSOMModule from './modules/CSSOM';
import CSSReadbackModule from './modules/CSSReadback';
import DOMAttributesModule from './modules/DOMAttributes';
import DOMContentHooks from './modules/DOMContentHooks';
import DOMHooksModule, { nativeElement, nativeNode } from './modules/DOMHooks';
import DownloadModule from './modules/Download';
import EntryTimingModule from './modules/EntryTiming';
import FormQueryModule from './modules/FormQuery';
import FragmentModule from './modules/Fragment';
import FramingModule from './modules/Framing';
import HistoryModule from './modules/History';
import IFrameModule from './modules/IFrame';
import IsolationModule from './modules/Isolation';
import LocationModule from './modules/Location';
import MediaEncryptedModule from './modules/MediaEncrypted';
import MediaSessionModule from './modules/MediaSession';
import MediaTaintModule from './modules/MediaTaint';
import MemoryModule from './modules/Memory';
import MutationObserverModule, { markerPrefix } from './modules/MutationObserver';
import NavigateModule from './modules/Navigate';
import NavigationHintModule from './modules/NavigationHint';
import NavigationTimingModule from './modules/NavigationTiming';
import NavigatorModule from './modules/Navigator';
import OpenModule from './modules/Open';
import PermissionsModule from './modules/Permissions';
import ReadbackModule from './modules/Readback';
import SandboxModule from './modules/Sandbox';
import ServiceWorkerModule from './modules/ServiceWorker';
import StorageModule from './modules/Storage';
import SyncModule from './modules/Sync';
import TokenListsModule from './modules/TokenLists';
import TrustedParseModule from './modules/TrustedParse';
import ViewTransitionModule from './modules/ViewTransition';
import VisitedModule from './modules/Visited';
import WebAssemblyPolicyModule from './modules/WebAssemblyPolicy';
import WebRTCModule from './modules/WebRTC';
import XMLHttpRequestModule from './modules/XMLHttpRequest';

/**
 * The Fingerprint module (./modules/Fingerprint.ts), a deferred part of the
 * bundle (./deferred.ts): it is added only where a surface is on, which no
 * default frame has, so the frames that never farble anything do not
 * evaluate it. Made when the client applies its modules, in this one's
 * place; it has no state before that.
 */
// a document's WebTransport stand-in and what carries its sessions are
// deferred parts, evaluated with its realm's first session
webTransportParts.standIn = () => deferred('webTransportStandIn');
webTransportParts.carry = () => deferred('carryWebTransport');
idbSizeParts.recordSize = () => deferred('recordSize');
idbSizeParts.storageUsage = () => deferred('storageUsage');
// and so are the methods behind navigator.storageBuckets' hooks
storageBucketParts.methods = () => deferred('bucketMethods');
// and the per-site legacy file system, with its first call
legacyFileSystemParts.partition = () => deferred('partitionLegacyFileSystem');
legacyFileSystemParts.drop = () => deferred('dropLegacyFileSystem');
// and the text of a mixed content notice, with a document's first notice
mixedContentParts.noticeText = () => deferred('noticeText');
// and the wording of the access API's errors, with a document's first
accessFailureParts.failures = () => deferred('accessFailures');
// and the un-routing of ReportingObserver's reports, with the first
reportParts.seen = () => deferred('reportsSeen');
reportParts.calls = () => deferred('observerCalls');
reportParts.made = () => deferred('madeReport');
// and the codec module's bytes, which a top compiles at its first seal from
// the parts its shell loaded (a document without them seals in JavaScript,
// with no request: ../../wasm/codec.ts), with the code that makes its
// instance of them (../../wasm/codecInstance.ts)
codecParts.bytes = () => heldPart('codecBytes')?.();
codecInstanceParts.made = () => heldPart('codecInstance');
// and what a page's add(), addAll() and caches.match() do, with the first
cacheCallParts.calls = () => deferred('cacheCalls');
// and what Origin.from() answers, with a realm's first call
originFromParts.answer = () => deferred('originFrom');
// and the readers of the maps of script files' rewrites and of code the
// inject rewrote, with the first position of one a page reads
positionParts.maps = () => deferred('positionReaders');
// and what reads a window as an array method or a list of arguments does,
// with a document's first such call
windowArrayParts.make = () => deferred('windowArrays');
// and what a worker's construction does past its checks, with the first
workerStartParts.start = () => deferred('workerStart');
// and what a WebSocket stand-in does, with the client a document opens
// its first WebSocket with
socketParts.standIns = () => deferred('socketStandIns');
// and the shells of a data: document a route names (../../rewriteHTML.ts
// routeHTML), with the first
setDocumentShells((name) => deferred(name));

// The two modules below are deferred parts a document applies as it starts,
// so a document that cannot have the parts (a frame under a top of another
// build whose file is gone) would load nothing: it loads without them
// (deferred-refusals-identity).
class FingerprintStandIn extends Module<DocumentClient> {
	apply() {
		let Fingerprint: DeferredParts['FingerprintModule'];
		try {
			Fingerprint = deferred('FingerprintModule');
		} catch (error) {
			// every surface reads as natively, what the browser shows the
			// page without the protection: the module leaves a surface it
			// cannot hook native too
			return;
		}
		new Fingerprint(this.client).apply();
	}
}

// the configured user-agent identity, only when one was set: the module is a
// deferred part, so a frame with none carries none of it
class NavigatorIdentityStandIn extends Module<DocumentClient> {
	apply() {
		let Identity: DeferredParts['NavigatorIdentityModule'];
		try {
			Identity = deferred('NavigatorIdentityModule');
		} catch (error) {
			// The browser's own agent would contradict the one the requests
			// carry: Navigator's strings are the configured agent's, as
			// src/userAgent.ts makes them (keep the two in step), and
			// userAgentData is gone, as in a document Chrome gives none (an
			// insecure context), so nothing of the browser's identity shows
			const client = this.client;
			const agent = client.configuredUserAgent!;
			const prototype = client.global.Navigator.prototype;
			const proxyModule = client.getModule(ProxyModule)!;
			for (const [name, value] of [
				['userAgent', agent],
				['appVersion', agent.slice(agent.indexOf('/') + 1)],
				[
					'platform',
					agent.indexOf('Android') !== -1 && /\bAndroid\b/.test(agent)
						? 'Linux armv8l'
						: 'Linux x86_64',
				],
			]) {
				const descriptor = Reflect.getOwnPropertyDescriptor(prototype, name);
				if (descriptor?.get)
					Reflect.defineProperty(prototype, name, {
						...descriptor,
						get: proxyModule.wrapFunction(
							descriptor.get,
							(target, that, args) => {
								// (the native getter still checks the receiver)
								Reflect.apply(target, that, args);
								return value;
							},
						),
					});
			}
			Reflect.deleteProperty(prototype, 'userAgentData');
			Reflect.deleteProperty(client.global, 'NavigatorUAData');
			return;
		}
		new Identity(this.client).apply();
	}
}

// the surfaces the FingerprintModule handles (every surface but performanceMemory,
// which is the Memory module): the module is added only when one of these is on
const FINGERPRINT_SURFACES: FpSurface[] = [
	'canvas',
	'webgl',
	'audio',
	'fonts',
	'screen',
	'hardwareConcurrency',
	'deviceMemory',
	'mediaDevices',
	'locale',
];

export function addClientModules(client: DocumentClient) {
	// first: it takes the natives the blocker's cosmetic rules use before
	// any other module hooks them (and nothing at all with the blocker off)
	client.addModule(AdblockModule);
	baseModules(client, NavigatorIdentityStandIn);
	// before History and Location: it takes the native history calls
	client.addModule(FragmentModule);
	client.addModule(HistoryModule);
	client.addModule(NavigatorModule);
	// before DOMAttributes: it takes the native getComputedStyle
	client.addModule(ViewTransitionModule);
	client.addModule(CredentialsModule);
	client.addModule(LocationModule);
	client.addModule(AnchorModule);
	client.addModule(DOMAttributesModule);
	client.addModule(DOMContentHooks);
	client.addModule(CSSOMModule);
	client.addModule(DOMHooksModule);
	// after DOMHooks: wraps the property getters its hooks defined
	client.addModule(TokenListsModule);
	client.addModule(IFrameModule);
	client.addModule(SyncModule);
	client.addModule(AudioModule);
	client.addModule(BlobDocumentsModule);
	// before Storage: it reads the proxy origin's own localStorage
	client.addModule(PermissionsModule);
	client.addModule(StorageModule);
	client.addModule(XMLHttpRequestModule);
	client.addModule(CookiesModule);
	client.addModule(CookieStoreModule);
	// after Storage, Cookies and IndexedDB: an opaque document's storage throws
	client.addModule(SandboxModule);
	// Framing before Context: it needs the native MessageEvent.source getter
	client.addModule(FramingModule);
	client.addModule(ContextModule);
	// after Context: wraps the MessageEvent.source getter it defined
	client.addModule(ServiceWorkerModule);
	client.addModule(OpenModule);
	client.addModule(DownloadModule);
	// after the base modules: their lists (Unroute) are what it reads
	client.addModule(EntryTimingModule);
	// after ResourceTiming: the older interfaces serialise its getters
	client.addModule(NavigationTimingModule);
	// before CanvasTaint: its canvas/webgl/audio readback hooks wrap the native
	// methods, and CanvasTaint's taint check then wraps those, so a tainted
	// canvas throws before anything is farbled. Added only when a farbling or
	// limiting surface is active for this host (every one is opt-in, off by
	// default), so a default frame installs nothing and pays no heap.
	if (
		FINGERPRINT_SURFACES.some((surface) => client.emulatesFingerprint(surface))
	)
		client.addModule(FingerprintStandIn);
	client.addModule(CanvasTaintModule);
	client.addModule(MediaTaintModule);
	client.addModule(MediaEncryptedModule);
	client.addModule(MediaSessionModule);
	client.addModule(IsolationModule);
	// STomp's per-site performance.memory (the `performanceMemory` surface, on
	// by default so a frame does not read the shared process heap of the page
	// that embeds it). Gated like every surface: one array check, and the module
	// (and its heap) is left out entirely when the host turned it off.
	if (client.emulatesFingerprint('performanceMemory'))
		client.addModule(MemoryModule);
	client.addModule(WebRTCModule);
	client.addModule(AnimationFramesModule);
	client.addModule(NavigateModule);
	client.addModule(NavigationHintModule);
	// after NavigationHint, whose FormData of a submission comes before it arms
	client.addModule(FormQueryModule);
	client.addModule(ClientHintsModule);
	client.addModule(VisitedModule);
	client.addModule(ContentSecurityModule);
	client.addModule(WebAssemblyPolicyModule);
	client.addModule(TrustedParseModule);
	client.addModule(ReadbackModule);
	client.addModule(CSSReadbackModule);
	// last: the Navigate module's own observer keeps the native constructor
	client.addModule(MutationObserverModule);
	// DOM identifier and CSS selector obfuscation (ControllerInit.obfuscateDom,
	// off by default; pass obfuscateDom: true to enable). Must run before
	// CalledModule so CalledModule's attachShadow/shadowRoot hooks wrap on top
	// of obfuscateDomHooks' re-anchored pristine handles instead of being
	// overwritten by them (shadow-root iframes in Dialing mode).
	if (client.config.obfuscateDom) client.addModule(ObfuscateDomStandIn);
	// just call stomp: after History, Visited and ObfuscateDomStandIn, whose
	// hooks and listener it wraps and follows
	if (client.called) client.addModule(CalledModule);
	if (client.config.frameBridge) client.addModule(FrameBridgeModule);
}

class ObfuscateDomStandIn extends Module<DocumentClient> {
	apply() {
		const key = this.client.config.obfuscateDom;
		if (!key) return;
		const group = this.client.groupClient as unknown as Record<string, any>;
		const install: DeferredParts['obfuscateDomHooks'] =
			group.__obfDomInstall ??
			(group.__obfDomInstall = deferred('obfuscateDomHooks'));
		install(this.client, key, {
			proxyModule: this.client.getModule(ProxyModule)!,
			nativeElement,
			nativeNode,
			prefix: markerPrefix(),
		});
	}
}

class FrameBridgeModule extends Module<DocumentClient> {
	apply() {
		const name = this.client.config.frameBridge;
		if (!name) return;
		const client = this.client;
		try {
			Reflect.defineProperty(client.global, name, {
				configurable: true,
				enumerable: false,
				writable: false,
				value: (payload: unknown) => {
					client.postToHost({
						[FRAME_BRIDGE]: { directory: client.directory, data: payload },
					});
				},
			});
		} catch {
			// non-configurable name
		}
	}
}

const createDOMClient = createClientFactory(DocumentClient, addClientModules);

export default createDOMClient;
