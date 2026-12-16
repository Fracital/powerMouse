export const VAULT_NAMESPACE = 'stomp';
export const VAULT_STORAGE_PREFIX = 'stomp-vault-v1';
export const DEFAULT_KDF_ITERATIONS = 600_000;

export const CipherType = {
	Login: 1,
	SecureNote: 2,
	Card: 3,
	Identity: 4,
} as const;
export type CipherType = (typeof CipherType)[keyof typeof CipherType];

export const UriMatchType = {
	Domain: 0,
	Host: 1,
	StartsWith: 2,
	Exact: 3,
	RegularExpression: 4,
	Never: 5,
} as const;
export type UriMatchType = (typeof UriMatchType)[keyof typeof UriMatchType];

export interface KdfConfig {
	kdf: number;
	kdfIterations: number;
	kdfMemory?: number | null;
	kdfParallelism?: number | null;
}

export interface SymmetricKey {
	encKey: Uint8Array;
	macKey: Uint8Array;
	raw: Uint8Array;
}

export interface VaultLoginUri {
	uri: string;
	match?: UriMatchType | null;
}

export interface VaultPasskey {
	credentialId: string;
	keyType: string;
	keyAlgorithm: string;
	keyCurve: string;
	keyValue: string;
	rpId: string;
	userHandle: string;
	userName?: string | null;
	counter: string;
	rpName?: string | null;
	userDisplayName?: string | null;
	discoverable: string;
	creationDate: string;
}

export interface VaultLogin {
	username?: string | null;
	password?: string | null;
	totp?: string | null;
	uris?: VaultLoginUri[];
	fido2Credentials?: VaultPasskey[];
	passwordRevisionDate?: string | null;
}

export interface VaultSecureNote {
	type: number;
}

export interface VaultCard {
	cardholderName?: string | null;
	brand?: string | null;
	number?: string | null;
	expMonth?: string | null;
	expYear?: string | null;
	code?: string | null;
}

export interface VaultIdentity {
	title?: string | null;
	firstName?: string | null;
	middleName?: string | null;
	lastName?: string | null;
	address1?: string | null;
	address2?: string | null;
	address3?: string | null;
	city?: string | null;
	state?: string | null;
	postalCode?: string | null;
	country?: string | null;
	company?: string | null;
	email?: string | null;
	phone?: string | null;
	ssn?: string | null;
	username?: string | null;
	passportNumber?: string | null;
	licenseNumber?: string | null;
}

export interface VaultField {
	name: string;
	value: string;
	type: number;
}

export interface VaultCipher {
	id: string;
	type: CipherType;
	name: string;
	notes?: string | null;
	folderId?: string | null;
	favorite: boolean;
	reprompt?: number;
	login?: VaultLogin | null;
	secureNote?: VaultSecureNote | null;
	card?: VaultCard | null;
	identity?: VaultIdentity | null;
	fields?: VaultField[] | null;
	creationDate?: string;
	revisionDate?: string;
	deletedDate?: string | null;
}

export type VaultCipherInput = Omit<VaultCipher, 'id'> & { id?: string };

export interface EncryptedCipherPayload {
	id?: string;
	type: CipherType;
	name: string;
	notes?: string | null;
	folderId?: string | null;
	favorite: boolean;
	reprompt?: number;
	login?: VaultLogin | null;
	secureNote?: VaultSecureNote | null;
	card?: VaultCard | null;
	identity?: VaultIdentity | null;
	fields?: VaultField[] | null;
	creationDate?: string;
	revisionDate?: string;
	deletedDate?: string | null;
}

export interface VaultFolder {
	id: string;
	name: string;
	revisionDate?: string;
}

export interface EncryptedFolderPayload {
	id?: string;
	name: string;
	revisionDate?: string;
}

export interface VaultSettings {
	autofillEnabled: boolean;
	offerToSave: boolean;
	autoLockMinutes: number;
	neverSaveHosts: string[];
	serverUrl: string;
}

export interface VaultStatus {
	state: 'signed_out' | 'locked' | 'unlocked';
	mode: 'remote' | 'local';
	email: string | null;
	name: string | null;
	serverUrl: string;
	namespace: string;
	lastSyncedAt: string | null;
	cipherCount: number;
	folderCount: number;
	autoLockMinutes: number;
}

export interface PasswordHealthReport {
	weak: VaultCipher[];
	reused: Array<{ password: string; ciphers: VaultCipher[] }>;
	score: number;
}

export interface TotpOptions {
	algorithm?: 'SHA-1' | 'SHA-256' | 'SHA-512';
	digits?: number;
	period?: number;
}

export interface TotpResult {
	code: string;
	period: number;
	remainingSeconds: number;
	digits: number;
}

export interface PasswordGeneratorOptions {
	length?: number;
	uppercase?: boolean;
	lowercase?: boolean;
	numbers?: boolean;
	symbols?: boolean;
	avoidAmbiguous?: boolean;
}

export interface PassphraseGeneratorOptions {
	words?: number;
	separator?: string;
	capitalize?: boolean;
	includeNumber?: boolean;
}

export interface StorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}
