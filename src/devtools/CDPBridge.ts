// Chrome DevTools Protocol JSON-RPC 2.0 router for Stomp.
// Supports request/response IDs, target/session multiplexing, domain
// registration, live event broadcasting, MessagePort/WebSocket transports,
// and deterministic dispose() with zero side effects on import.

export const CDP_ERROR_CODES = {
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
	SESSION_NOT_FOUND: -32001,
	BRIDGE_DISPOSED: -32002,
} as const;

export type CDPRequestId = number | string;

export interface CDPRequest {
	jsonrpc?: '2.0';
	id: CDPRequestId;
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

export interface CDPErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export interface CDPResponse {
	jsonrpc?: '2.0';
	id: CDPRequestId;
	result?: Record<string, unknown>;
	error?: CDPErrorObject;
	sessionId?: string;
}

export interface CDPEvent {
	jsonrpc?: '2.0';
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

export type CDPMessage = CDPRequest | CDPResponse | CDPEvent;

export type CDPTargetType =
	'page' | 'iframe' | 'worker' | 'service_worker' | 'extension' | 'other';

export interface CDPTargetInfo {
	targetId: string;
	type: CDPTargetType;
	title: string;
	url: string;
	attached: boolean;
	browserContextId?: string;
	metadata?: Record<string, unknown>;
}

export interface CDPSessionInfo {
	sessionId: string;
	targetId: string;
}

export interface CDPMethodContext {
	bridge: CDPBridge;
	method: string;
	domain: string;
	command: string;
	sessionId?: string;
	targetId?: string;
	emitEvent: (method: string, params?: Record<string, unknown>) => void;
}

export type CDPMethodHandler = (
	params: Record<string, unknown>,
	context: CDPMethodContext,
) => unknown | Promise<unknown>;

export type CDPDomainHandlerMap = Record<string, CDPMethodHandler>;

export interface CDPDomainModule {
	name?: string;
	methods: CDPDomainHandlerMap;
	dispose?: () => void;
}

export interface CDPTargetRegistration {
	targetId?: string;
	type: CDPTargetType;
	title?: string;
	url?: string;
	browserContextId?: string;
	metadata?: Record<string, unknown>;
	domains?: Record<string, CDPDomainHandlerMap | CDPDomainModule>;
}

export interface CDPTransport {
	send(message: CDPResponse | CDPEvent): void;
	onMessage(handler: (raw: unknown) => void): () => void;
	close?: () => void;
}

export interface MessagePortLike {
	postMessage(data: unknown): void;
	addEventListener?(
		type: 'message',
		listener: (event: { data?: unknown }) => void,
	): void;
	removeEventListener?(
		type: 'message',
		listener: (event: { data?: unknown }) => void,
	): void;
	on?(event: 'message', listener: (data: unknown) => void): void;
	off?(event: 'message', listener: (data: unknown) => void): void;
	start?(): void;
	close?(): void;
}

export interface WebSocketLike {
	readyState?: number;
	send(data: string): void;
	addEventListener?(
		type: 'message' | 'close',
		listener: (event: { data?: unknown }) => void,
	): void;
	removeEventListener?(
		type: 'message' | 'close',
		listener: (event: { data?: unknown }) => void,
	): void;
	on?(event: 'message' | 'close', listener: (...args: unknown[]) => void): void;
	off?(
		event: 'message' | 'close',
		listener: (...args: unknown[]) => void,
	): void;
	close?(code?: number, reason?: string): void;
}

export interface CDPBridgeOptions {
	/** Include `"jsonrpc": "2.0"` on outgoing responses and events (default: true). */
	includeJsonRpcField?: boolean;
	/** Register built-in Target.* domain commands (default: true). */
	registerBuiltInTargetDomain?: boolean;
}

export class CDPProtocolError extends Error {
	readonly code: number;
	readonly data?: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = 'CDPProtocolError';
		this.code = code;
		this.data = data;
	}
}

interface StoredDomain {
	methods: Map<string, CDPMethodHandler>;
	dispose?: () => void;
}

interface TargetRecord {
	info: CDPTargetInfo;
	domains: Map<string, StoredDomain>;
	sessions: Set<string>;
}

interface AttachedTransport {
	transport: CDPTransport;
	unlisten: () => void;
}

function isDomainModule(
	value: CDPDomainHandlerMap | CDPDomainModule,
): value is CDPDomainModule {
	return (
		typeof value === 'object' &&
		value !== null &&
		'methods' in value &&
		typeof (value as CDPDomainModule).methods === 'object' &&
		(value as CDPDomainModule).methods !== null
	);
}

function normalizeDomain(
	domain: CDPDomainHandlerMap | CDPDomainModule,
): StoredDomain {
	const methods = new Map<string, CDPMethodHandler>();
	const source = isDomainModule(domain) ? domain.methods : domain;
	const hasOwn = Object.prototype.hasOwnProperty;
	for (const key in source) {
		if (!hasOwn.call(source, key)) continue;
		const handler = source[key];
		if (typeof handler === 'function') {
			methods.set(key, handler);
		}
	}
	return {
		methods,
		dispose: isDomainModule(domain) ? domain.dispose : undefined,
	};
}

let sharedTextDecoder: TextDecoder | null = null;

function getTextDecoder(): TextDecoder {
	if (!sharedTextDecoder) {
		sharedTextDecoder = new TextDecoder();
	}
	return sharedTextDecoder;
}

function safeErrorMessage(err: unknown): string {
	try {
		if (err instanceof Error) {
			return String(err.message);
		}
		return String(err);
	} catch {
		return 'Unserializable error';
	}
}

function decodeRawMessage(raw: unknown): unknown {
	if (typeof raw === 'string') {
		return JSON.parse(raw);
	}
	if (typeof Uint8Array !== 'undefined' && raw instanceof Uint8Array) {
		return JSON.parse(getTextDecoder().decode(raw));
	}
	if (typeof ArrayBuffer !== 'undefined' && raw instanceof ArrayBuffer) {
		return JSON.parse(getTextDecoder().decode(new Uint8Array(raw)));
	}
	return raw;
}

export class CDPBridge {
	private readonly includeJsonRpcField: boolean;
	private readonly rootDomains = new Map<string, StoredDomain>();
	private readonly targets = new Map<string, TargetRecord>();
	private readonly sessions = new Map<string, string>();
	private readonly eventListeners = new Set<(event: CDPEvent) => void>();
	private readonly transports = new Map<CDPTransport, AttachedTransport>();
	private defaultTargetId: string | undefined;
	private discoverTargets = false;
	private nextTargetSeq = 1;
	private nextSessionSeq = 1;
	private disposed = false;

	constructor(options: CDPBridgeOptions = {}) {
		this.includeJsonRpcField = options.includeJsonRpcField ?? true;
		if (options.registerBuiltInTargetDomain !== false) {
			this.registerBuiltInTargetDomain();
		}
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	registerDomain(
		name: string,
		domain: CDPDomainHandlerMap | CDPDomainModule,
		targetId?: string,
	): () => void {
		this.assertNotDisposed();
		const store = this.getDomainStore(targetId);
		const prev = store.get(name);
		if (prev?.dispose) {
			try {
				prev.dispose();
			} catch {
				// Ignore teardown errors when replacing a domain handler.
			}
		}
		const stored = normalizeDomain(domain);
		store.set(name, stored);
		return () => {
			if (store.get(name) === stored) {
				this.unregisterDomain(name, targetId);
			}
		};
	}

	unregisterDomain(name: string, targetId?: string): boolean {
		const store = targetId
			? this.targets.get(targetId)?.domains
			: this.rootDomains;
		if (!store) return false;
		const existing = store.get(name);
		if (!existing) return false;
		store.delete(name);
		if (existing.dispose) {
			try {
				existing.dispose();
			} catch {
				// Ignore domain teardown errors during unregistration.
			}
		}
		return true;
	}

	registerMethod(
		fullMethod: string,
		handler: CDPMethodHandler,
		targetId?: string,
	): () => void {
		this.assertNotDisposed();
		const dot = fullMethod.indexOf('.');
		if (dot <= 0 || dot === fullMethod.length - 1) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				`Method name must be in "Domain.command" format: ${fullMethod}`,
			);
		}
		const domainName = fullMethod.slice(0, dot);
		const commandName = fullMethod.slice(dot + 1);
		const store = this.getDomainStore(targetId);
		let domain = store.get(domainName);
		if (!domain) {
			domain = { methods: new Map() };
			store.set(domainName, domain);
		}
		domain.methods.set(commandName, handler);
		return () => {
			if (domain?.methods.get(commandName) === handler) {
				domain.methods.delete(commandName);
			}
		};
	}

	registerTarget(registration: CDPTargetRegistration): CDPTargetInfo {
		this.assertNotDisposed();
		const targetId = registration.targetId ?? `target-${this.nextTargetSeq++}`;
		if (this.targets.has(targetId)) {
			this.unregisterTarget(targetId);
		}
		const info: CDPTargetInfo = {
			targetId,
			type: registration.type,
			title: registration.title ?? '',
			url: registration.url ?? 'about:blank',
			attached: false,
			browserContextId: registration.browserContextId,
			metadata: registration.metadata
				? { ...registration.metadata }
				: undefined,
		};
		const domains = new Map<string, StoredDomain>();
		if (registration.domains) {
			for (const [domainName, domainDef] of Object.entries(
				registration.domains,
			)) {
				domains.set(domainName, normalizeDomain(domainDef));
			}
		}
		this.targets.set(targetId, {
			info,
			domains,
			sessions: new Set(),
		});
		if (this.discoverTargets) {
			this.emitEvent('Target.targetCreated', {
				targetInfo: { ...info },
			});
		}
		return { ...info };
	}

	unregisterTarget(targetId: string): boolean {
		const record = this.targets.get(targetId);
		if (!record) return false;
		for (const sessionId of record.sessions) {
			this.sessions.delete(sessionId);
			if (!this.disposed) {
				this.emitEvent('Target.detachedFromTarget', {
					sessionId,
					targetId,
				});
			}
		}
		record.sessions.clear();
		record.info.attached = false;
		for (const domain of record.domains.values()) {
			if (domain.dispose) {
				try {
					domain.dispose();
				} catch {
					// Ignore domain teardown errors during target removal.
				}
			}
		}
		record.domains.clear();
		this.targets.delete(targetId);
		if (this.defaultTargetId === targetId) {
			this.defaultTargetId = undefined;
		}
		if (this.discoverTargets && !this.disposed) {
			this.emitEvent('Target.targetDestroyed', { targetId });
		}
		return true;
	}

	listTargets(): CDPTargetInfo[] {
		const out: CDPTargetInfo[] = [];
		for (const record of this.targets.values()) {
			out.push({ ...record.info });
		}
		return out;
	}

	setDefaultTarget(targetId: string | undefined): void {
		if (targetId !== undefined && !this.targets.has(targetId)) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				`Unknown targetId: ${targetId}`,
			);
		}
		this.defaultTargetId = targetId;
	}

	attachToTarget(targetId: string): CDPSessionInfo {
		this.assertNotDisposed();
		const record = this.targets.get(targetId);
		if (!record) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				`Target not found: ${targetId}`,
			);
		}
		const sessionId = `session-${this.nextSessionSeq++}`;
		this.sessions.set(sessionId, targetId);
		record.sessions.add(sessionId);
		record.info.attached = true;
		this.emitEvent('Target.attachedToTarget', {
			sessionId,
			targetInfo: { ...record.info },
			waitingForDebugger: false,
		});
		return { sessionId, targetId };
	}

	detachFromTarget(sessionId: string): boolean {
		const targetId = this.sessions.get(sessionId);
		if (!targetId) return false;
		this.sessions.delete(sessionId);
		const record = this.targets.get(targetId);
		if (record) {
			record.sessions.delete(sessionId);
			record.info.attached = record.sessions.size > 0;
		}
		if (!this.disposed) {
			this.emitEvent('Target.detachedFromTarget', {
				sessionId,
				targetId,
			});
		}
		return true;
	}

	listSessions(): CDPSessionInfo[] {
		const out: CDPSessionInfo[] = new Array(this.sessions.size);
		let idx = 0;
		for (const entry of this.sessions) {
			out[idx++] = { sessionId: entry[0], targetId: entry[1] };
		}
		return out;
	}

	async dispatch(request: CDPRequest): Promise<CDPResponse> {
		if (!request || typeof request !== 'object') {
			return this.makeErrorResponse(
				0,
				CDP_ERROR_CODES.INVALID_REQUEST,
				'Invalid JSON-RPC 2.0 CDP request',
			);
		}
		if (this.disposed) {
			return this.makeErrorResponse(
				request.id ?? 0,
				CDP_ERROR_CODES.BRIDGE_DISPOSED,
				'CDPBridge has been disposed',
				undefined,
				request.sessionId,
			);
		}
		if (
			typeof request.method !== 'string' ||
			((typeof request.id !== 'number' || !Number.isFinite(request.id)) &&
				typeof request.id !== 'string')
		) {
			const fallbackId =
				typeof request.id === 'number' && Number.isFinite(request.id)
					? request.id
					: typeof request.id === 'string'
						? request.id
						: 0;
			return this.makeErrorResponse(
				fallbackId,
				CDP_ERROR_CODES.INVALID_REQUEST,
				'Invalid JSON-RPC 2.0 CDP request',
			);
		}

		const dot = request.method.indexOf('.');
		if (dot <= 0 || dot === request.method.length - 1) {
			return this.makeErrorResponse(
				request.id,
				CDP_ERROR_CODES.METHOD_NOT_FOUND,
				`Unknown CDP method: ${request.method}`,
				undefined,
				request.sessionId,
			);
		}

		let targetId: string | undefined = this.defaultTargetId;
		if (request.sessionId !== undefined) {
			const mapped = this.sessions.get(request.sessionId);
			if (!mapped) {
				return this.makeErrorResponse(
					request.id,
					CDP_ERROR_CODES.SESSION_NOT_FOUND,
					`Session not found: ${request.sessionId}`,
					undefined,
					request.sessionId,
				);
			}
			targetId = mapped;
		}

		const domainName = request.method.slice(0, dot);
		const commandName = request.method.slice(dot + 1);
		const handler = this.resolveHandler(domainName, commandName, targetId);
		if (!handler) {
			return this.makeErrorResponse(
				request.id,
				CDP_ERROR_CODES.METHOD_NOT_FOUND,
				`Method not found: ${request.method}`,
				undefined,
				request.sessionId,
			);
		}

		const params =
			request.params && typeof request.params === 'object'
				? request.params
				: {};
		const context: CDPMethodContext = {
			bridge: this,
			method: request.method,
			domain: domainName,
			command: commandName,
			sessionId: request.sessionId,
			targetId,
			emitEvent: (eventMethod, eventParams) => {
				this.emitEvent(eventMethod, eventParams, request.sessionId);
			},
		};

		try {
			const rawResult = await handler(params, context);
			const result =
				rawResult !== null &&
				rawResult !== undefined &&
				typeof rawResult === 'object'
					? (rawResult as Record<string, unknown>)
					: {};
			return this.makeSuccessResponse(request.id, result, request.sessionId);
		} catch (err) {
			if (err instanceof CDPProtocolError) {
				return this.makeErrorResponse(
					request.id,
					err.code,
					err.message,
					err.data,
					request.sessionId,
				);
			}
			const message = safeErrorMessage(err);
			return this.makeErrorResponse(
				request.id,
				CDP_ERROR_CODES.INTERNAL_ERROR,
				message,
				undefined,
				request.sessionId,
			);
		}
	}

	async handleRawMessage(raw: unknown): Promise<CDPResponse | null> {
		let parsed: unknown;
		try {
			parsed = decodeRawMessage(raw);
		} catch (err) {
			const message = safeErrorMessage(err);
			return this.makeErrorResponse(
				0,
				CDP_ERROR_CODES.PARSE_ERROR,
				`Failed to parse JSON-RPC message: ${message}`,
			);
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return this.makeErrorResponse(
				0,
				CDP_ERROR_CODES.INVALID_REQUEST,
				'JSON-RPC message must be an object',
			);
		}
		const msg = parsed as Record<string, unknown>;
		// Ignore messages without an id or method (e.g. echoed events or responses).
		if (msg.method === undefined) {
			return null;
		}
		if (msg.id === undefined) {
			return null;
		}
		return this.dispatch(msg as unknown as CDPRequest);
	}

	emitEvent(
		method: string,
		params?: Record<string, unknown>,
		sessionId?: string,
	): void {
		if (this.disposed) return;
		const event = {} as {
			-readonly [K in keyof CDPEvent]: CDPEvent[K];
		};
		if (this.includeJsonRpcField) event.jsonrpc = '2.0';
		event.method = method;
		if (params !== undefined) event.params = params;
		if (sessionId !== undefined) event.sessionId = sessionId;
		for (const listener of this.eventListeners) {
			try {
				listener(event);
			} catch {
				// Listener failures must not break broadcast to other subscribers.
			}
		}
		for (const { transport } of this.transports.values()) {
			try {
				transport.send(event);
			} catch {
				// Transport send errors are isolated per transport.
			}
		}
	}

	onEvent(listener: (event: CDPEvent) => void): () => void {
		this.assertNotDisposed();
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	attachTransport(transport: CDPTransport): () => void {
		this.assertNotDisposed();
		if (this.transports.has(transport)) {
			return () => {
				this.detachTransport(transport);
			};
		}
		const unlisten = transport.onMessage((raw) => {
			if (this.disposed) return;
			void this.handleRawMessage(raw)
				.then((response) => {
					if (response && !this.disposed && this.transports.has(transport)) {
						try {
							transport.send(response);
						} catch {
							// Ignore send errors on closing transports.
						}
					}
				})
				.catch(() => {
					// Ignore unexpected handler rejections on detached transports.
				});
		});
		this.transports.set(transport, { transport, unlisten });
		return () => {
			this.detachTransport(transport);
		};
	}

	/**
	 * Emits a target-scoped event to every session attached to `targetId`, or
	 * falls back to `fallbackSessionId` when no target or sessions are attached.
	 */
	emitTargetEvent(
		targetId: string | undefined,
		method: string,
		params: Record<string, unknown> = {},
		fallbackSessionId?: string,
	): void {
		if (targetId) {
			const record = this.targets.get(targetId);
			if (record && record.sessions.size > 0) {
				for (const sessionId of record.sessions) {
					this.emitEvent(method, params, sessionId);
				}
				return;
			}
		}
		this.emitEvent(method, params, fallbackSessionId);
	}

	detachTransport(transport: CDPTransport): boolean {
		const entry = this.transports.get(transport);
		if (!entry) return false;
		this.transports.delete(transport);
		try {
			entry.unlisten();
		} catch {
			// Ignore unlisten errors on already-closed transports.
		}
		try {
			entry.transport.close?.();
		} catch {
			// Ignore close errors on already-closed transports.
		}
		return true;
	}

	attachMessagePort(
		port: MessagePortLike,
		options: { closeOnDetach?: boolean } = {},
	): () => void {
		this.assertNotDisposed();
		const closeOnDetach = options.closeOnDetach ?? false;
		const transport: CDPTransport = {
			send(message) {
				port.postMessage(message);
			},
			onMessage(handler) {
				if (typeof port.addEventListener === 'function') {
					const listener = (event: { data?: unknown }) => {
						handler(event.data);
					};
					port.addEventListener('message', listener);
					if (typeof port.start === 'function') {
						port.start();
					}
					return () => {
						port.removeEventListener?.('message', listener);
					};
				}
				if (typeof port.on === 'function') {
					const listener = (data: unknown) => {
						handler(data);
					};
					port.on('message', listener);
					if (typeof port.start === 'function') {
						port.start();
					}
					return () => {
						port.off?.('message', listener);
					};
				}
				throw new CDPProtocolError(
					CDP_ERROR_CODES.INVALID_PARAMS,
					'MessagePort does not support addEventListener or on',
				);
			},
			close: closeOnDetach ? () => port.close?.() : undefined,
		};
		return this.attachTransport(transport);
	}

	attachWebSocket(
		ws: WebSocketLike,
		options: { closeOnDetach?: boolean } = {},
	): () => void {
		this.assertNotDisposed();
		if (ws.readyState === 3) {
			return () => {};
		}
		const closeOnDetach = options.closeOnDetach ?? false;
		const detachSelf = () => {
			this.detachTransport(transport);
		};
		const transport: CDPTransport = {
			send(message) {
				// WebSocket.OPEN is 1; when readyState is present, skip closed sockets.
				if (ws.readyState !== undefined && ws.readyState !== 1) {
					return;
				}
				ws.send(JSON.stringify(message));
			},
			onMessage(handler) {
				if (typeof ws.addEventListener === 'function') {
					const msgListener = (event: { data?: unknown }) => {
						handler(event.data);
					};
					const closeListener = () => {
						detachSelf();
					};
					ws.addEventListener('message', msgListener);
					ws.addEventListener('close', closeListener);
					return () => {
						ws.removeEventListener?.('message', msgListener);
						ws.removeEventListener?.('close', closeListener);
					};
				}
				if (typeof ws.on === 'function') {
					const msgListener = (data: unknown) => {
						handler(data);
					};
					const closeListener = () => {
						detachSelf();
					};
					ws.on('message', msgListener);
					ws.on('close', closeListener);
					return () => {
						ws.off?.('message', msgListener);
						ws.off?.('close', closeListener);
					};
				}
				throw new CDPProtocolError(
					CDP_ERROR_CODES.INVALID_PARAMS,
					'WebSocket does not support addEventListener or on',
				);
			},
			close: closeOnDetach ? () => ws.close?.() : undefined,
		};
		return this.attachTransport(transport);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;

		for (const transport of this.transports.keys()) {
			this.detachTransport(transport);
		}
		this.eventListeners.clear();

		for (const target of this.targets.values()) {
			for (const domain of target.domains.values()) {
				if (domain.dispose) {
					try {
						domain.dispose();
					} catch {
						// Ignore teardown errors.
					}
				}
			}
			target.domains.clear();
			target.sessions.clear();
		}
		this.targets.clear();
		this.sessions.clear();

		for (const domain of this.rootDomains.values()) {
			if (domain.dispose) {
				try {
					domain.dispose();
				} catch {
					// Ignore teardown errors.
				}
			}
		}
		this.rootDomains.clear();
		this.defaultTargetId = undefined;
		this.discoverTargets = false;
	}

	private registerBuiltInTargetDomain(): void {
		this.registerDomain('Target', {
			getTargets: () => ({
				targetInfos: this.listTargets(),
			}),
			attachToTarget: (params) => {
				const targetId = params.targetId;
				if (typeof targetId !== 'string' || !targetId) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'Target.attachToTarget requires a string targetId',
					);
				}
				const session = this.attachToTarget(targetId);
				return { sessionId: session.sessionId };
			},
			detachFromTarget: (params) => {
				const sessionId = params.sessionId;
				if (typeof sessionId !== 'string' || !sessionId) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'Target.detachFromTarget requires a string sessionId',
					);
				}
				const detached = this.detachFromTarget(sessionId);
				if (!detached) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.SESSION_NOT_FOUND,
						`Session not found: ${sessionId}`,
					);
				}
				return {};
			},
			setDiscoverTargets: (params) => {
				const discover = Boolean(params.discover);
				this.discoverTargets = discover;
				if (discover) {
					for (const targetInfo of this.listTargets()) {
						this.emitEvent('Target.targetCreated', { targetInfo });
					}
				}
				return {};
			},
		});
	}

	private getDomainStore(targetId?: string): Map<string, StoredDomain> {
		if (targetId === undefined) {
			return this.rootDomains;
		}
		const target = this.targets.get(targetId);
		if (!target) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				`Target not found: ${targetId}`,
			);
		}
		return target.domains;
	}

	private resolveHandler(
		domainName: string,
		commandName: string,
		targetId?: string,
	): CDPMethodHandler | undefined {
		if (targetId !== undefined) {
			const targetHandler = this.targets
				.get(targetId)
				?.domains.get(domainName)
				?.methods.get(commandName);
			if (targetHandler) return targetHandler;
		}
		return this.rootDomains.get(domainName)?.methods.get(commandName);
	}

	private makeSuccessResponse(
		id: CDPRequestId,
		result: Record<string, unknown>,
		sessionId?: string,
	): CDPResponse {
		const res = {} as {
			-readonly [K in keyof CDPResponse]: CDPResponse[K];
		};
		if (this.includeJsonRpcField) res.jsonrpc = '2.0';
		res.id = id;
		res.result = result;
		if (sessionId !== undefined) res.sessionId = sessionId;
		return res;
	}

	private makeErrorResponse(
		id: CDPRequestId,
		code: number,
		message: string,
		data?: unknown,
		sessionId?: string,
	): CDPResponse {
		const error: { code: number; message: string; data?: unknown } = {
			code,
			message,
		};
		if (data !== undefined) error.data = data;
		const res = {} as {
			-readonly [K in keyof CDPResponse]: CDPResponse[K];
		};
		if (this.includeJsonRpcField) res.jsonrpc = '2.0';
		res.id = id;
		res.error = error;
		if (sessionId !== undefined) res.sessionId = sessionId;
		return res;
	}

	private assertNotDisposed(): void {
		if (this.disposed) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.BRIDGE_DISPOSED,
				'CDPBridge has been disposed',
			);
		}
	}
}
