import { checkProfile, profileStoreName } from '../profile';
import {
	CipherType,
	DEFAULT_KDF_ITERATIONS,
	VAULT_NAMESPACE,
	VAULT_STORAGE_PREFIX,
	type EncryptedCipherPayload,
	type EncryptedFolderPayload,
	type KdfConfig,
	type PasswordHealthReport,
	type StorageLike,
	type SymmetricKey,
	type VaultCipher,
	type VaultCipherInput,
	type VaultFolder,
	type VaultSettings,
	type VaultStatus,
} from './types';
import {
	decryptCipher,
	decryptFolder,
	deriveMasterKey,
	deriveMasterPasswordHash,
	encryptCipher,
	encryptFolder,
	evaluatePasswordStrength,
	generateSymmetricKey,
	stretchMasterKey,
	unwrapSymmetricKey,
	wrapSymmetricKey,
	zeroKey,
} from './VaultCrypto';

const CIPHER_SEARCH_META_RE = /[.*+?^${}()|[\]\\]/;
const CIPHER_SEARCH_META_RE_G = /[.*+?^${}()|[\]\\]/g;

export class VaultTwoFactorRequiredError extends Error {
	readonly providers: string[];
	constructor(
		providers: string[],
		message = 'Two-factor authentication required',
	) {
		super(message);
		this.name = 'VaultTwoFactorRequiredError';
		this.providers = providers;
	}
}

export interface VaultClientOptions {
	serverUrl?: string;
	namespace?: string;
	profile?: string;
	fetchImpl?: typeof fetch;
	storage?: StorageLike;
	deviceId?: string;
	deviceName?: string;
	clientId?: string;
}

interface PersistedEnvelope {
	version: 1;
	namespace: string;
	mode: 'remote' | 'local';
	email: string;
	name: string | null;
	serverUrl: string;
	kdf: number;
	kdfIterations: number;
	protectedKey: string;
	accessToken: string | null;
	refreshToken: string | null;
	lastSyncedAt: string | null;
	ciphers: EncryptedCipherPayload[];
	folders: Array<EncryptedFolderPayload & { id: string }>;
}

const DEFAULT_SETTINGS: VaultSettings = {
	autofillEnabled: true,
	offerToSave: true,
	autoLockMinutes: 15,
	neverSaveHosts: [],
	serverUrl: '/vault',
};

const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

function randomUuid(): string {
	if (typeof globalThis.crypto?.randomUUID === 'function') {
		return globalThis.crypto.randomUUID();
	}
	const bytes = new Uint8Array(16);
	globalThis.crypto.getRandomValues(bytes);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	return (
		HEX_LUT[bytes[0]!] +
		HEX_LUT[bytes[1]!] +
		HEX_LUT[bytes[2]!] +
		HEX_LUT[bytes[3]!] +
		'-' +
		HEX_LUT[bytes[4]!] +
		HEX_LUT[bytes[5]!] +
		'-' +
		HEX_LUT[bytes[6]!] +
		HEX_LUT[bytes[7]!] +
		'-' +
		HEX_LUT[bytes[8]!] +
		HEX_LUT[bytes[9]!] +
		'-' +
		HEX_LUT[bytes[10]!] +
		HEX_LUT[bytes[11]!] +
		HEX_LUT[bytes[12]!] +
		HEX_LUT[bytes[13]!] +
		HEX_LUT[bytes[14]!] +
		HEX_LUT[bytes[15]!]
	);
}

function normalizeServerUrl(url: string): string {
	const trimmed = url.trim();
	let end = trimmed.length;
	while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end--;
	return (end === trimmed.length ? trimmed : trimmed.slice(0, end)) || '/vault';
}

const SIMPLE_HOST_RE = /^(?:https?:\/\/)?([a-z0-9.-]+)(?:\/|$)/;

function extractHost(urlOrHost: string): string {
	const raw = urlOrHost.trim().toLowerCase();
	if (!raw) return '';
	const match = SIMPLE_HOST_RE.exec(raw);
	if (match) {
		const host = match[1];
		const dot = host.lastIndexOf('.');
		if (
			dot > 0 &&
			host.charCodeAt(dot + 1) >= 97 &&
			host.charCodeAt(0) !== 46 &&
			host.indexOf('..') === -1
		)
			return host;
	}
	try {
		const parsed = raw.includes('://')
			? new URL(raw)
			: new URL(`https://${raw}`);
		return parsed.hostname;
	} catch {
		return raw.startsWith('www.') ? raw.slice(4) : raw;
	}
}

function pickField<T>(
	obj: Record<string, unknown>,
	camel: string,
	pascal: string,
): T | undefined {
	if (obj[camel] !== undefined) return obj[camel] as T;
	if (obj[pascal] !== undefined) return obj[pascal] as T;
	return undefined;
}

export class VaultClient {
	readonly #namespace: string;
	readonly #profile: string;
	readonly #fetch: typeof fetch;
	readonly #customStorage?: StorageLike;
	readonly #clientId: string;
	readonly #deviceName: string;
	#deviceId: string;
	#serverUrl: string;
	#settings: VaultSettings;
	#envelope: PersistedEnvelope | null = null;
	#symKey: SymmetricKey | null = null;
	#ciphers: VaultCipher[] = [];
	#folders: VaultFolder[] = [];
	#listeners = new Set<(status: VaultStatus) => void>();
	#autoLockTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(options: VaultClientOptions = {}) {
		this.#namespace =
			(options.namespace ?? VAULT_NAMESPACE).trim() || VAULT_NAMESPACE;
		this.#profile = checkProfile(options.profile);
		this.#fetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.#customStorage = options.storage;
		this.#clientId = options.clientId ?? 'web';
		this.#deviceName = options.deviceName ?? 'STomp';

		this.#settings = this.#loadSettings();
		this.#serverUrl = normalizeServerUrl(
			options.serverUrl ?? this.#settings.serverUrl ?? '/vault',
		);
		this.#settings.serverUrl = this.#serverUrl;

		this.#deviceId = options.deviceId ?? this.#loadOrCreateDeviceId();
		this.#envelope = this.#loadEnvelope();
	}

	// ---- Profile-scoped storage helpers (verified by test/store-names.mjs) ----------------------

	#storageKeyBase(suffix: string): string {
		return `${VAULT_STORAGE_PREFIX}:${this.#namespace}:${suffix}`;
	}

	#storageGet(suffix: string): string | null {
		const base = this.#storageKeyBase(suffix);
		if (this.#customStorage) {
			return this.#customStorage.getItem(profileStoreName(base, this.#profile));
		}
		if (typeof globalThis.localStorage === 'undefined') return null;
		try {
			return globalThis.localStorage.getItem(
				profileStoreName(base, this.#profile),
			);
		} catch {
			return null;
		}
	}

	#storageSet(suffix: string, value: string): void {
		const base = this.#storageKeyBase(suffix);
		if (this.#customStorage) {
			try {
				this.#customStorage.setItem(
					profileStoreName(base, this.#profile),
					value,
				);
			} catch {
				// storage quota or restricted context
			}
			return;
		}
		if (typeof globalThis.localStorage === 'undefined') return;
		try {
			globalThis.localStorage.setItem(
				profileStoreName(base, this.#profile),
				value,
			);
		} catch {
			// storage quota or restricted context
		}
	}

	#storageRemove(suffix: string): void {
		const base = this.#storageKeyBase(suffix);
		if (this.#customStorage) {
			this.#customStorage.removeItem(profileStoreName(base, this.#profile));
			return;
		}
		if (typeof globalThis.localStorage === 'undefined') return;
		try {
			globalThis.localStorage.removeItem(profileStoreName(base, this.#profile));
		} catch {
			// ignore
		}
	}

	#loadOrCreateDeviceId(): string {
		const existing = this.#storageGet('device-id');
		if (existing) return existing;
		const id = randomUuid();
		this.#storageSet('device-id', id);
		return id;
	}

	#loadSettings(): VaultSettings {
		const raw = this.#storageGet('settings');
		if (!raw) return { ...DEFAULT_SETTINGS, neverSaveHosts: [] };
		try {
			const parsed = JSON.parse(raw) as Partial<VaultSettings>;
			return {
				autofillEnabled:
					parsed.autofillEnabled ?? DEFAULT_SETTINGS.autofillEnabled,
				offerToSave: parsed.offerToSave ?? DEFAULT_SETTINGS.offerToSave,
				autoLockMinutes:
					typeof parsed.autoLockMinutes === 'number' &&
					parsed.autoLockMinutes >= 0
						? parsed.autoLockMinutes
						: DEFAULT_SETTINGS.autoLockMinutes,
				neverSaveHosts: Array.isArray(parsed.neverSaveHosts)
					? parsed.neverSaveHosts.filter(
							(h): h is string => typeof h === 'string',
						)
					: [],
				serverUrl:
					typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()
						? normalizeServerUrl(parsed.serverUrl)
						: DEFAULT_SETTINGS.serverUrl,
			};
		} catch {
			return { ...DEFAULT_SETTINGS, neverSaveHosts: [] };
		}
	}

	#saveSettings(): void {
		this.#storageSet('settings', JSON.stringify(this.#settings));
	}

	#loadEnvelope(): PersistedEnvelope | null {
		const raw = this.#storageGet('envelope');
		if (!raw) return null;
		try {
			const parsed = JSON.parse(raw) as PersistedEnvelope;
			// Strict namespace isolation: refuse to load an envelope from another namespace
			if (parsed.version !== 1 || parsed.namespace !== this.#namespace) {
				return null;
			}
			return parsed;
		} catch {
			return null;
		}
	}

	#saveEnvelope(): void {
		if (!this.#envelope) {
			this.#storageRemove('envelope');
			return;
		}
		this.#storageSet('envelope', JSON.stringify(this.#envelope));
	}

	// ---- Status & Listeners ---------------------------------------------------------------------

	getStatus(): VaultStatus {
		const state = !this.#envelope
			? 'signed_out'
			: this.#symKey
				? 'unlocked'
				: 'locked';
		let cipherCount = 0;
		const cipherList = this.#symKey ? this.#ciphers : this.#envelope?.ciphers;
		if (cipherList) {
			for (let i = 0; i < cipherList.length; i++) {
				if (!cipherList[i].deletedDate) cipherCount++;
			}
		}
		return {
			state,
			mode: this.#envelope?.mode ?? 'local',
			email: this.#envelope?.email ?? null,
			name: this.#envelope?.name ?? null,
			serverUrl: this.#envelope?.serverUrl ?? this.#serverUrl,
			namespace: this.#namespace,
			lastSyncedAt: this.#envelope?.lastSyncedAt ?? null,
			cipherCount,
			folderCount: this.#symKey
				? this.#folders.length
				: (this.#envelope?.folders.length ?? 0),
			autoLockMinutes: this.#settings.autoLockMinutes,
		};
	}

	isUnlocked(): boolean {
		return this.#symKey !== null && this.#envelope !== null;
	}

	onChange(listener: (status: VaultStatus) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	#notify(): void {
		const status = this.getStatus();
		for (const listener of this.#listeners) {
			try {
				listener(status);
			} catch {
				// isolate listener errors
			}
		}
	}

	#resetAutoLockTimer(): void {
		if (this.#autoLockTimer !== null) {
			clearTimeout(this.#autoLockTimer);
			this.#autoLockTimer = null;
		}
		if (!this.isUnlocked()) return;
		const mins = this.#settings.autoLockMinutes;
		if (Number.isFinite(mins) && mins > 0) {
			const delay = Math.min(mins * 60_000, 0x7fffffff);
			const timer = setTimeout(() => {
				this.lock();
			}, delay);
			const unref = (timer as unknown as { unref?: () => void }).unref;
			if (typeof unref === 'function') {
				unref.call(timer);
			}
			this.#autoLockTimer = timer;
		}
	}

	touchActivity(): void {
		this.#resetAutoLockTimer();
	}

	setAutoLockMinutes(minutes: number): void {
		this.#settings.autoLockMinutes = Number.isFinite(minutes)
			? Math.max(0, Math.floor(minutes))
			: 0;
		this.#saveSettings();
		this.#resetAutoLockTimer();
		this.#notify();
	}

	getSettings(): VaultSettings {
		return {
			...this.#settings,
			neverSaveHosts: [...this.#settings.neverSaveHosts],
		};
	}

	updateSettings(patch: Partial<VaultSettings>): void {
		if (patch.autofillEnabled !== undefined) {
			this.#settings.autofillEnabled = Boolean(patch.autofillEnabled);
		}
		if (patch.offerToSave !== undefined) {
			this.#settings.offerToSave = Boolean(patch.offerToSave);
		}
		const rawAutoLock = patch.autoLockMinutes;
		if (rawAutoLock !== undefined) {
			this.#settings.autoLockMinutes = Number.isFinite(rawAutoLock)
				? Math.max(0, Math.floor(rawAutoLock))
				: 0;
		}
		if (patch.neverSaveHosts !== undefined) {
			const seen = new Set<string>();
			const out: string[] = [];
			const list = patch.neverSaveHosts;
			for (let i = 0; i < list.length; i++) {
				const h = extractHost(list[i]);
				if (h && !seen.has(h)) {
					seen.add(h);
					out.push(h);
				}
			}
			this.#settings.neverSaveHosts = out;
		}
		if (patch.serverUrl !== undefined) {
			this.#serverUrl = normalizeServerUrl(patch.serverUrl);
			this.#settings.serverUrl = this.#serverUrl;
		}
		this.#saveSettings();
		this.#resetAutoLockTimer();
		this.#notify();
	}

	addNeverSaveHost(urlOrHost: string): void {
		const host = extractHost(urlOrHost);
		if (!host) return;
		if (!this.#settings.neverSaveHosts.includes(host)) {
			this.#settings.neverSaveHosts.push(host);
			this.#saveSettings();
			this.#notify();
		}
	}

	removeNeverSaveHost(urlOrHost: string): void {
		const host = extractHost(urlOrHost);
		const next = this.#settings.neverSaveHosts.filter((h) => h !== host);
		if (next.length !== this.#settings.neverSaveHosts.length) {
			this.#settings.neverSaveHosts = next;
			this.#saveSettings();
			this.#notify();
		}
	}

	isNeverSaveUrl(url: string): boolean {
		const host = extractHost(url);
		if (!host) return false;
		return this.#settings.neverSaveHosts.includes(host);
	}

	// ---- HTTP Transport with X-Vault-Namespace --------------------------------------------------

	#buildUrl(path: string): string {
		const base = this.#envelope?.serverUrl ?? this.#serverUrl;
		const cleanPath = path.startsWith('/') ? path : `/${path}`;
		return `${base}${cleanPath}`;
	}

	async #request(
		path: string,
		init: RequestInit & { auth?: boolean } = {},
		retried = false,
	): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set('X-Vault-Namespace', this.#namespace);
		if (init.auth && this.#envelope?.accessToken) {
			headers.set('Authorization', `Bearer ${this.#envelope.accessToken}`);
		}
		const resp = await this.#fetch(this.#buildUrl(path), {
			...init,
			headers,
		});
		if (
			resp.status === 401 &&
			init.auth &&
			!retried &&
			this.#envelope?.refreshToken
		) {
			const refreshed = await this.refreshToken();
			if (refreshed) {
				return this.#request(path, init, true);
			}
		}
		return resp;
	}

	// ---- Authentication & Account Lifecycle -----------------------------------------------------

	async prelogin(email: string): Promise<KdfConfig> {
		const resp = await this.#request('/identity/accounts/prelogin', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email: email.trim().toLowerCase() }),
		});
		if (!resp.ok) {
			throw new Error(`Prelogin failed (${resp.status})`);
		}
		const data = (await resp.json()) as Record<string, unknown>;
		return {
			kdf: pickField<number>(data, 'kdf', 'Kdf') ?? 0,
			kdfIterations:
				pickField<number>(data, 'kdfIterations', 'KdfIterations') ??
				DEFAULT_KDF_ITERATIONS,
			kdfMemory:
				pickField<number | null>(data, 'kdfMemory', 'KdfMemory') ?? null,
			kdfParallelism:
				pickField<number | null>(data, 'kdfParallelism', 'KdfParallelism') ??
				null,
		};
	}

	async register(params: {
		email: string;
		masterPassword: string;
		name?: string;
		masterPasswordHint?: string;
		kdfIterations?: number;
		serverUrl?: string;
	}): Promise<VaultStatus> {
		if (params.serverUrl) {
			this.#serverUrl = normalizeServerUrl(params.serverUrl);
			this.#settings.serverUrl = this.#serverUrl;
			this.#saveSettings();
		}
		const email = params.email.trim().toLowerCase();
		const kdfIterations = params.kdfIterations ?? DEFAULT_KDF_ITERATIONS;

		const masterKey = await deriveMasterKey(
			params.masterPassword,
			email,
			kdfIterations,
		);
		let stretched: SymmetricKey | null = null;
		let symKey: SymmetricKey | null = null;
		try {
			const masterPasswordHash = await deriveMasterPasswordHash(
				masterKey,
				params.masterPassword,
			);
			stretched = await stretchMasterKey(masterKey);
			symKey = generateSymmetricKey();
			const protectedKey = await wrapSymmetricKey(symKey, stretched);

			const resp = await this.#request('/api/accounts/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					email,
					name: params.name ?? '',
					masterPasswordHash,
					masterPasswordHint: params.masterPasswordHint ?? null,
					key: protectedKey,
					kdf: 0,
					kdfIterations,
				}),
			});
			if (!resp.ok) {
				const errText = await this.#extractErrorMessage(resp);
				throw new Error(errText || `Registration failed (${resp.status})`);
			}
		} finally {
			zeroKey(masterKey);
			zeroKey(stretched);
			zeroKey(symKey);
		}

		// Sign in immediately after registration
		return this.login({
			email,
			masterPassword: params.masterPassword,
			serverUrl: this.#serverUrl,
		});
	}

	async login(params: {
		email: string;
		masterPassword: string;
		twoFactorToken?: string;
		twoFactorProvider?: number;
		serverUrl?: string;
	}): Promise<VaultStatus> {
		if (params.serverUrl) {
			this.#serverUrl = normalizeServerUrl(params.serverUrl);
			this.#settings.serverUrl = this.#serverUrl;
			this.#saveSettings();
		}
		const email = params.email.trim().toLowerCase();
		const kdfConfig = await this.prelogin(email);
		if (kdfConfig.kdf !== 0) {
			throw new Error(`Unsupported KDF type: ${kdfConfig.kdf}`);
		}

		// Preserve any unlocked local-only items so they can be merged into the remote vault
		const pendingLocalCiphers =
			this.#envelope?.mode === 'local' && this.#symKey
				? [...this.#ciphers]
				: [];
		const pendingLocalFolders =
			this.#envelope?.mode === 'local' && this.#symKey
				? [...this.#folders]
				: [];

		const masterKey = await deriveMasterKey(
			params.masterPassword,
			email,
			kdfConfig.kdfIterations,
		);
		let stretched: SymmetricKey | null = null;
		try {
			const masterPasswordHash = await deriveMasterPasswordHash(
				masterKey,
				params.masterPassword,
			);
			const form = new URLSearchParams();
			form.set('grant_type', 'password');
			form.set('username', email);
			form.set('password', masterPasswordHash);
			form.set('scope', 'api offline_access');
			form.set('client_id', this.#clientId);
			form.set('deviceIdentifier', this.#deviceId);
			form.set('deviceName', this.#deviceName);
			form.set('deviceType', '9');
			if (params.twoFactorToken) {
				form.set('twoFactorProvider', String(params.twoFactorProvider ?? 0));
				form.set('twoFactorToken', params.twoFactorToken.trim());
			}

			const resp = await this.#request('/identity/connect/token', {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: form.toString(),
			});
			const data = (await resp.json().catch(() => ({}))) as Record<
				string,
				unknown
			>;
			if (!resp.ok) {
				const providers = pickField<string[]>(
					data,
					'twoFactorProviders',
					'TwoFactorProviders',
				);
				if (Array.isArray(providers) && providers.length > 0) {
					throw new VaultTwoFactorRequiredError(
						providers,
						String(
							data.error_description ?? 'Two-factor authentication required.',
						),
					);
				}
				const errModel = data.ErrorModel as { Message?: string } | undefined;
				throw new Error(
					errModel?.Message ??
						String(data.error_description ?? `Login failed (${resp.status})`),
				);
			}

			const accessToken = String(data.access_token ?? '');
			const refreshToken = data.refresh_token
				? String(data.refresh_token)
				: null;
			const protectedKey = pickField<string>(data, 'key', 'Key') ?? '';
			if (!accessToken || !protectedKey) {
				throw new Error(
					'Server response missing access_token or protected key',
				);
			}

			stretched = await stretchMasterKey(masterKey);
			const symKey = await unwrapSymmetricKey(protectedKey, stretched);

			zeroKey(this.#symKey);
			this.#symKey = symKey;
			this.#envelope = {
				version: 1,
				namespace: this.#namespace,
				mode: 'remote',
				email,
				name: null,
				serverUrl: this.#serverUrl,
				kdf: kdfConfig.kdf,
				kdfIterations: kdfConfig.kdfIterations,
				protectedKey,
				accessToken,
				refreshToken,
				lastSyncedAt: null,
				ciphers: [],
				folders: [],
			};
			this.#saveEnvelope();
			this.#resetAutoLockTimer();
		} finally {
			zeroKey(masterKey);
			zeroKey(stretched);
		}

		// Sync remote vault first, then merge any offline local items into it
		await this.sync();
		if (pendingLocalFolders.length > 0 || pendingLocalCiphers.length > 0) {
			await this.#mergeLocalItemsIntoRemote(
				pendingLocalFolders,
				pendingLocalCiphers,
			);
			await this.sync();
		}

		this.#notify();
		return this.getStatus();
	}

	async #mergeLocalItemsIntoRemote(
		localFolders: VaultFolder[],
		localCiphers: VaultCipher[],
	): Promise<void> {
		const folderMap = new Map<string, string>();
		for (const lf of localFolders) {
			const existing = this.#folders.find((f) => f.name === lf.name);
			if (existing) {
				folderMap.set(lf.id, existing.id);
			} else {
				const created = await this.createFolder(lf.name);
				folderMap.set(lf.id, created.id);
			}
		}
		for (const lc of localCiphers) {
			if (lc.deletedDate) continue;
			const alreadyExists = this.#ciphers.some(
				(c) =>
					!c.deletedDate &&
					c.type === lc.type &&
					c.name === lc.name &&
					(c.login?.username ?? '') === (lc.login?.username ?? ''),
			);
			if (alreadyExists) continue;
			const { id: _ignored, ...rest } = lc;
			void _ignored;
			await this.createCipher({
				...rest,
				folderId: lc.folderId ? (folderMap.get(lc.folderId) ?? null) : null,
			});
		}
	}

	async setupLocalVault(
		masterPassword: string,
		email = 'local@stomp.local',
		kdfIterations = DEFAULT_KDF_ITERATIONS,
	): Promise<VaultStatus> {
		const normalizedEmail = email.trim().toLowerCase() || 'local@stomp.local';
		const masterKey = await deriveMasterKey(
			masterPassword,
			normalizedEmail,
			kdfIterations,
		);
		let stretched: SymmetricKey | null = null;
		try {
			stretched = await stretchMasterKey(masterKey);
			const symKey = generateSymmetricKey();
			const protectedKey = await wrapSymmetricKey(symKey, stretched);

			zeroKey(this.#symKey);
			this.#symKey = symKey;
			this.#ciphers = [];
			this.#folders = [];
			this.#envelope = {
				version: 1,
				namespace: this.#namespace,
				mode: 'local',
				email: normalizedEmail,
				name: 'Local Vault',
				serverUrl: this.#serverUrl,
				kdf: 0,
				kdfIterations,
				protectedKey,
				accessToken: null,
				refreshToken: null,
				lastSyncedAt: new Date().toISOString(),
				ciphers: [],
				folders: [],
			};
			this.#saveEnvelope();
			this.#resetAutoLockTimer();
			this.#notify();
			return this.getStatus();
		} finally {
			zeroKey(masterKey);
			zeroKey(stretched);
		}
	}

	async unlock(masterPassword: string): Promise<VaultStatus> {
		if (!this.#envelope) {
			throw new Error('No vault found to unlock');
		}
		const masterKey = await deriveMasterKey(
			masterPassword,
			this.#envelope.email,
			this.#envelope.kdfIterations,
		);
		let stretched: SymmetricKey | null = null;
		try {
			stretched = await stretchMasterKey(masterKey);
			const symKey = await unwrapSymmetricKey(
				this.#envelope.protectedKey,
				stretched,
			);
			zeroKey(this.#symKey);
			this.#symKey = symKey;
			await this.#decryptCachedEnvelope();
			this.#resetAutoLockTimer();
			this.#notify();
			return this.getStatus();
		} catch {
			throw new Error('Incorrect master password');
		} finally {
			zeroKey(masterKey);
			zeroKey(stretched);
		}
	}

	lock(): void {
		if (this.#autoLockTimer !== null) {
			clearTimeout(this.#autoLockTimer);
			this.#autoLockTimer = null;
		}
		zeroKey(this.#symKey);
		this.#symKey = null;
		this.#ciphers = [];
		this.#folders = [];
		this.#notify();
	}

	async logout(): Promise<void> {
		this.lock();
		this.#envelope = null;
		this.#storageRemove('envelope');
		this.#notify();
	}

	async refreshToken(): Promise<boolean> {
		if (!this.#envelope?.refreshToken) return false;
		const form = new URLSearchParams();
		form.set('grant_type', 'refresh_token');
		form.set('refresh_token', this.#envelope.refreshToken);
		form.set('client_id', this.#clientId);

		const resp = await this.#request('/identity/connect/token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: form.toString(),
		});
		if (!resp.ok) return false;
		const data = (await resp.json()) as Record<string, unknown>;
		if (typeof data.access_token !== 'string') return false;
		this.#envelope.accessToken = data.access_token;
		if (typeof data.refresh_token === 'string') {
			this.#envelope.refreshToken = data.refresh_token;
		}
		this.#saveEnvelope();
		return true;
	}

	// ---- Sync & Decryption ----------------------------------------------------------------------

	#requireUnlocked(): SymmetricKey {
		if (!this.#symKey || !this.#envelope) {
			throw new Error('Vault is locked');
		}
		this.#resetAutoLockTimer();
		return this.#symKey;
	}

	async #decryptCachedEnvelope(): Promise<void> {
		const symKey = this.#requireUnlocked();
		const env = this.#envelope!;
		this.#folders = await Promise.all(
			env.folders.map((f) => decryptFolder(f, symKey)),
		);
		this.#ciphers = await Promise.all(
			env.ciphers.map((c) => decryptCipher(c, symKey)),
		);
	}

	async sync(): Promise<{ ciphers: VaultCipher[]; folders: VaultFolder[] }> {
		const symKey = this.#requireUnlocked();
		const env = this.#envelope!;
		if (env.mode === 'local' || !env.accessToken) {
			await this.#decryptCachedEnvelope();
			this.#notify();
			return { ciphers: this.getCiphers(), folders: this.getFolders() };
		}

		const resp = await this.#request('/api/sync', {
			method: 'GET',
			auth: true,
		});
		if (!resp.ok) {
			throw new Error(`Vault sync failed (${resp.status})`);
		}
		const data = (await resp.json()) as {
			profile?: { name?: string | null; email?: string; key?: string };
			folders?: Array<EncryptedFolderPayload & { id: string }>;
			ciphers?: EncryptedCipherPayload[];
		};

		if (data.profile?.name !== undefined) {
			env.name = data.profile.name;
		}
		env.folders = Array.isArray(data.folders) ? data.folders : [];
		env.ciphers = Array.isArray(data.ciphers) ? data.ciphers : [];
		env.lastSyncedAt = new Date().toISOString();
		this.#saveEnvelope();

		this.#folders = await Promise.all(
			env.folders.map((f) => decryptFolder(f, symKey)),
		);
		this.#ciphers = await Promise.all(
			env.ciphers.map((c) => decryptCipher(c, symKey)),
		);
		this.#notify();
		return { ciphers: this.getCiphers(), folders: this.getFolders() };
	}

	// ---- Cipher & Folder CRUD -------------------------------------------------------------------

	getCiphers(): VaultCipher[] {
		if (!this.#symKey) return [];
		const out: VaultCipher[] = [];
		const ciphers = this.#ciphers;
		for (let i = 0, len = ciphers.length; i < len; i++) {
			const c = ciphers[i];
			if (!c.deletedDate) out.push({ ...c });
		}
		return out;
	}

	getFolders(): VaultFolder[] {
		if (!this.#symKey) return [];
		return this.#folders.map((f) => ({ ...f }));
	}

	searchCiphers(query: string, type?: CipherType): VaultCipher[] {
		const q = query.trim().toLowerCase();
		if (!q) {
			return type === undefined
				? this.getCiphers()
				: this.getCiphers().filter((c) => c.type === type);
		}
		let asciiRe: RegExp | null = null;
		let isAscii = true;
		for (let i = 0; i < q.length; i++) {
			if (q.charCodeAt(i) > 127) {
				isAscii = false;
				break;
			}
		}
		if (isAscii) {
			asciiRe = new RegExp(
				CIPHER_SEARCH_META_RE.test(q)
					? q.replace(CIPHER_SEARCH_META_RE_G, '\\$&')
					: q,
				'i',
			);
		}
		const matchField = (s: string): boolean => {
			if (asciiRe === null) return s.toLowerCase().includes(q);
			for (let i = 0; i < s.length; i++) {
				if (s.charCodeAt(i) > 127) return s.toLowerCase().includes(q);
			}
			return asciiRe.test(s);
		};
		return this.getCiphers().filter((c) => {
			if (type !== undefined && c.type !== type) return false;
			if (matchField(c.name)) return true;
			if (c.notes && matchField(c.notes)) return true;
			const login = c.login;
			if (login) {
				if (login.username && matchField(login.username)) return true;
				const uris = login.uris;
				if (uris) {
					for (let i = 0; i < uris.length; i++) {
						if (matchField(uris[i].uri)) return true;
					}
				}
				const creds = login.fido2Credentials;
				if (creds) {
					for (let i = 0; i < creds.length; i++) {
						const pk = creds[i];
						if (matchField(pk.rpId)) return true;
						if (pk.userName && matchField(pk.userName)) return true;
					}
				}
			}
			return false;
		});
	}

	async createCipher(input: VaultCipherInput): Promise<VaultCipher> {
		const symKey = this.#requireUnlocked();
		const env = this.#envelope!;
		const now = new Date().toISOString();
		const encrypted = await encryptCipher(input, symKey);

		if (env.mode === 'remote' && env.accessToken) {
			const resp = await this.#request('/api/ciphers', {
				method: 'POST',
				auth: true,
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(encrypted),
			});
			if (!resp.ok) {
				throw new Error(
					(await this.#extractErrorMessage(resp)) ||
						`Create cipher failed (${resp.status})`,
				);
			}
			const createdEnc = (await resp.json()) as EncryptedCipherPayload;
			env.ciphers.push(createdEnc);
			env.lastSyncedAt = now;
			this.#saveEnvelope();
			const decrypted = await decryptCipher(createdEnc, symKey);
			this.#ciphers.push(decrypted);
			this.#notify();
			return decrypted;
		}

		const localEnc: EncryptedCipherPayload = {
			...encrypted,
			id: input.id ?? randomUuid(),
			creationDate: now,
			revisionDate: now,
			deletedDate: null,
		};
		env.ciphers.push(localEnc);
		env.lastSyncedAt = now;
		this.#saveEnvelope();
		const decrypted = await decryptCipher(localEnc, symKey);
		this.#ciphers.push(decrypted);
		this.#notify();
		return decrypted;
	}

	async updateCipher(
		id: string,
		patch: Partial<Omit<VaultCipher, 'id'>>,
	): Promise<VaultCipher> {
		const symKey = this.#requireUnlocked();
		const env = this.#envelope!;
		const existing = this.#ciphers.find((c) => c.id === id);
		if (!existing) throw new Error(`Cipher not found: ${id}`);

		const merged: VaultCipherInput = {
			...existing,
			...patch,
			id,
		};
		const encrypted = await encryptCipher(merged, symKey);
		const now = new Date().toISOString();

		if (env.mode === 'remote' && env.accessToken) {
			const resp = await this.#request(
				`/api/ciphers/${encodeURIComponent(id)}`,
				{
					method: 'PUT',
					auth: true,
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(encrypted),
				},
			);
			if (!resp.ok) {
				throw new Error(
					(await this.#extractErrorMessage(resp)) ||
						`Update cipher failed (${resp.status})`,
				);
			}
			const updatedEnc = (await resp.json()) as EncryptedCipherPayload;
			const idx = env.ciphers.findIndex((c) => c.id === id);
			if (idx >= 0) env.ciphers[idx] = updatedEnc;
			else env.ciphers.push(updatedEnc);
			env.lastSyncedAt = now;
			this.#saveEnvelope();
			const decrypted = await decryptCipher(updatedEnc, symKey);
			const memIdx = this.#ciphers.findIndex((c) => c.id === id);
			if (memIdx >= 0) this.#ciphers[memIdx] = decrypted;
			this.#notify();
			return decrypted;
		}

		const localEnc: EncryptedCipherPayload = {
			...encrypted,
			id,
			creationDate: existing.creationDate ?? now,
			revisionDate: now,
			deletedDate: existing.deletedDate ?? null,
		};
		const idx = env.ciphers.findIndex((c) => c.id === id);
		if (idx >= 0) env.ciphers[idx] = localEnc;
		env.lastSyncedAt = now;
		this.#saveEnvelope();
		const decrypted = await decryptCipher(localEnc, symKey);
		const memIdx = this.#ciphers.findIndex((c) => c.id === id);
		if (memIdx >= 0) this.#ciphers[memIdx] = decrypted;
		this.#notify();
		return decrypted;
	}

	async deleteCipher(id: string, soft = false): Promise<void> {
		this.#requireUnlocked();
		const env = this.#envelope!;
		const now = new Date().toISOString();

		if (env.mode === 'remote' && env.accessToken) {
			const path = soft
				? `/api/ciphers/${encodeURIComponent(id)}/delete`
				: `/api/ciphers/${encodeURIComponent(id)}`;
			const resp = await this.#request(path, {
				method: soft ? 'PUT' : 'DELETE',
				auth: true,
			});
			if (!resp.ok) {
				throw new Error(`Delete cipher failed (${resp.status})`);
			}
		}

		if (soft) {
			const enc = env.ciphers.find((c) => c.id === id);
			if (enc) enc.deletedDate = now;
			const mem = this.#ciphers.find((c) => c.id === id);
			if (mem) mem.deletedDate = now;
		} else {
			env.ciphers = env.ciphers.filter((c) => c.id !== id);
			this.#ciphers = this.#ciphers.filter((c) => c.id !== id);
		}
		env.lastSyncedAt = now;
		this.#saveEnvelope();
		this.#notify();
	}

	async restoreCipher(id: string): Promise<VaultCipher> {
		const symKey = this.#requireUnlocked();
		const env = this.#envelope!;
		const now = new Date().toISOString();

		if (env.mode === 'remote' && env.accessToken) {
			const resp = await this.#request(
				`/api/ciphers/${encodeURIComponent(id)}/restore`,
				{ method: 'PUT', auth: true },
			);
			if (!resp.ok) {
				throw new Error(`Restore cipher failed (${resp.status})`);
			}
			const restoredEnc = (await resp.json()) as EncryptedCipherPayload;
			const idx = env.ciphers.findIndex((c) => c.id === id);
			if (idx >= 0) env.ciphers[idx] = restoredEnc;
			const decrypted = await decryptCipher(restoredEnc, symKey);
			const memIdx = this.#ciphers.findIndex((c) => c.id === id);
			if (memIdx >= 0) this.#ciphers[memIdx] = decrypted;
			env.lastSyncedAt = now;
			this.#saveEnvelope();
			this.#notify();
			return decrypted;
		}

		const enc = env.ciphers.find((c) => c.id === id);
		if (enc) enc.deletedDate = null;
		const mem = this.#ciphers.find((c) => c.id === id);
		if (!mem) throw new Error(`Cipher not found: ${id}`);
		mem.deletedDate = null;
		env.lastSyncedAt = now;
		this.#saveEnvelope();
		this.#notify();
		return { ...mem };
	}

	async createFolder(name: string): Promise<VaultFolder> {
		const symKey = this.#requireUnlocked();
		const env = this.#envelope!;
		const encrypted = await encryptFolder(name, symKey);
		const now = new Date().toISOString();

		if (env.mode === 'remote' && env.accessToken) {
			const resp = await this.#request('/api/folders', {
				method: 'POST',
				auth: true,
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(encrypted),
			});
			if (!resp.ok) {
				throw new Error(`Create folder failed (${resp.status})`);
			}
			const createdEnc = (await resp.json()) as EncryptedFolderPayload & {
				id: string;
			};
			env.folders.push(createdEnc);
			this.#saveEnvelope();
			const decrypted = await decryptFolder(createdEnc, symKey);
			this.#folders.push(decrypted);
			this.#notify();
			return decrypted;
		}

		const localEnc = { ...encrypted, id: randomUuid(), revisionDate: now };
		env.folders.push(localEnc);
		this.#saveEnvelope();
		const decrypted = await decryptFolder(localEnc, symKey);
		this.#folders.push(decrypted);
		this.#notify();
		return decrypted;
	}

	async updateFolder(id: string, name: string): Promise<VaultFolder> {
		const symKey = this.#requireUnlocked();
		const env = this.#envelope!;
		const encrypted = await encryptFolder(name, symKey);
		const now = new Date().toISOString();

		if (env.mode === 'remote' && env.accessToken) {
			const resp = await this.#request(
				`/api/folders/${encodeURIComponent(id)}`,
				{
					method: 'PUT',
					auth: true,
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(encrypted),
				},
			);
			if (!resp.ok) {
				throw new Error(`Update folder failed (${resp.status})`);
			}
			const updatedEnc = (await resp.json()) as EncryptedFolderPayload & {
				id: string;
			};
			const idx = env.folders.findIndex((f) => f.id === id);
			if (idx >= 0) env.folders[idx] = updatedEnc;
			this.#saveEnvelope();
			const decrypted = await decryptFolder(updatedEnc, symKey);
			const memIdx = this.#folders.findIndex((f) => f.id === id);
			if (memIdx >= 0) this.#folders[memIdx] = decrypted;
			this.#notify();
			return decrypted;
		}

		const localEnc = { ...encrypted, id, revisionDate: now };
		const idx = env.folders.findIndex((f) => f.id === id);
		if (idx >= 0) env.folders[idx] = localEnc;
		this.#saveEnvelope();
		const decrypted = await decryptFolder(localEnc, symKey);
		const memIdx = this.#folders.findIndex((f) => f.id === id);
		if (memIdx >= 0) this.#folders[memIdx] = decrypted;
		this.#notify();
		return decrypted;
	}

	async deleteFolder(id: string): Promise<void> {
		this.#requireUnlocked();
		const env = this.#envelope!;

		if (env.mode === 'remote' && env.accessToken) {
			const resp = await this.#request(
				`/api/folders/${encodeURIComponent(id)}`,
				{
					method: 'DELETE',
					auth: true,
				},
			);
			if (!resp.ok) {
				throw new Error(`Delete folder failed (${resp.status})`);
			}
		}

		env.folders = env.folders.filter((f) => f.id !== id);
		this.#folders = this.#folders.filter((f) => f.id !== id);
		for (const c of env.ciphers) {
			if (c.folderId === id) c.folderId = null;
		}
		for (const c of this.#ciphers) {
			if (c.folderId === id) c.folderId = null;
		}
		this.#saveEnvelope();
		this.#notify();
	}

	// ---- Password Health & Encrypted Export/Import ----------------------------------------------

	getPasswordHealth(): PasswordHealthReport {
		const logins = this.getCiphers().filter(
			(c) => c.type === CipherType.Login && c.login?.password,
		);
		const weak: VaultCipher[] = [];
		const byPassword = new Map<string, VaultCipher[]>();

		for (const cipher of logins) {
			const pw = cipher.login?.password ?? '';
			const strength = evaluatePasswordStrength(pw);
			if (strength.score < 50) weak.push(cipher);
			const list = byPassword.get(pw) ?? [];
			list.push(cipher);
			byPassword.set(pw, list);
		}

		const reused: Array<{ password: string; ciphers: VaultCipher[] }> = [];
		for (const [password, ciphers] of byPassword) {
			if (ciphers.length > 1) reused.push({ password, ciphers });
		}

		const total = logins.length;
		if (total === 0) return { weak: [], reused: [], score: 100 };
		const weakPenalty = (weak.length / total) * 50;
		const reusedCount = reused.reduce((sum, g) => sum + g.ciphers.length, 0);
		const reusedPenalty = (reusedCount / total) * 50;
		const score = Math.max(0, Math.round(100 - weakPenalty - reusedPenalty));
		return { weak, reused, score };
	}

	exportEncryptedJson(): string {
		if (!this.#envelope) {
			throw new Error('No vault available to export');
		}
		return JSON.stringify(
			{
				encrypted: true,
				namespace: this.#namespace,
				exportedAt: new Date().toISOString(),
				folders: this.#envelope.folders,
				items: this.#envelope.ciphers,
			},
			null,
			2,
		);
	}

	async importEncryptedJson(json: string): Promise<number> {
		const symKey = this.#requireUnlocked();
		const parsed = JSON.parse(json) as {
			encrypted?: boolean;
			items?: EncryptedCipherPayload[];
			ciphers?: EncryptedCipherPayload[];
		};
		const items = Array.isArray(parsed.items)
			? parsed.items
			: Array.isArray(parsed.ciphers)
				? parsed.ciphers
				: [];
		let imported = 0;
		for (const item of items) {
			// Verify item can be decrypted with current key (or accept plaintext Bitwarden export)
			const dec = await decryptCipher(item, symKey);
			const { id: _id, ...rest } = dec;
			void _id;
			await this.createCipher(rest);
			imported++;
		}
		return imported;
	}

	async #extractErrorMessage(resp: Response): Promise<string> {
		try {
			const data = (await resp.json()) as {
				message?: string;
				error_description?: string;
				ErrorModel?: { Message?: string };
			};
			return (
				data.message ?? data.ErrorModel?.Message ?? data.error_description ?? ''
			);
		} catch {
			return '';
		}
	}

	destroy(): void {
		this.lock();
		this.#listeners.clear();
	}
}
