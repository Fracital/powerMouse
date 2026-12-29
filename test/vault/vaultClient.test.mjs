import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
	CipherType,
	getRegistrableDomain,
	matchCredentialsForUrl,
	UriMatchType,
	VAULT_NAMESPACE,
	VaultClient,
	VaultCrypto,
	VaultTwoFactorRequiredError,
} from '../../dist/vault.mjs';

function createMemoryStorage() {
	const map = new Map();
	return {
		map,
		getItem(key) {
			return map.has(key) ? map.get(key) : null;
		},
		setItem(key, value) {
			map.set(key, String(value));
		},
		removeItem(key) {
			map.delete(key);
		},
	};
}

/**
 * In-memory mock implementing holyWisp's Vaultwarden 1.37.1 wire protocol
 * (`src/apps/vault_auth.c` + `src/apps/vault_api.c`), recording every
 * `X-Vault-Namespace` header for strict isolation verification.
 */
function createMockHolyWispVault({
	require2fa = false,
	valid2faCode = '123456',
} = {}) {
	const users = new Map();
	const folders = new Map();
	const ciphers = new Map();
	const namespacesSeen = [];
	let seq = 0;
	let failNextSyncWith401 = false;

	const jsonResp = (status, obj) =>
		new Response(JSON.stringify(obj), {
			status,
			headers: { 'Content-Type': 'application/json' },
		});

	const fetchImpl = async (url, init = {}) => {
		const headers = new Headers(init.headers);
		namespacesSeen.push(headers.get('X-Vault-Namespace'));

		const parsed = new URL(url, 'https://vault.test');
		const path = parsed.pathname.replace(/^\/vault/, '');
		const method = (init.method || 'GET').toUpperCase();
		const bodyText = typeof init.body === 'string' ? init.body : '';

		if (method === 'POST' && path === '/api/accounts/register') {
			const body = JSON.parse(bodyText);
			const email = body.email.trim().toLowerCase();
			if (users.has(email)) {
				return jsonResp(400, { message: 'User already exists.' });
			}
			users.set(email, {
				email,
				name: body.name || '',
				masterPasswordHash: body.masterPasswordHash,
				key: body.key,
				kdf: body.kdf ?? 0,
				kdfIterations: body.kdfIterations ?? 600000,
			});
			return jsonResp(200, {});
		}

		if (method === 'POST' && path === '/identity/accounts/prelogin') {
			const body = JSON.parse(bodyText);
			const email = body.email.trim().toLowerCase();
			const user = users.get(email);
			return jsonResp(200, {
				kdf: user?.kdf ?? 0,
				kdfIterations: user?.kdfIterations ?? 600000,
				kdfMemory: null,
				kdfParallelism: null,
			});
		}

		if (method === 'POST' && path === '/identity/connect/token') {
			const form = new URLSearchParams(bodyText);
			const grantType = form.get('grant_type');
			if (grantType === 'password') {
				const email = (form.get('username') || '').trim().toLowerCase();
				const password = form.get('password') || '';
				const user = users.get(email);
				if (!user || user.masterPasswordHash !== password) {
					return jsonResp(400, {
						error: 'invalid_grant',
						error_description: 'invalid_username_or_password',
					});
				}
				if (require2fa) {
					const provider = form.get('twoFactorProvider');
					const token = form.get('twoFactorToken');
					if (provider !== '0' || token !== valid2faCode) {
						return jsonResp(400, {
							error: 'invalid_grant',
							error_description: 'Two factor required.',
							TwoFactorProviders: ['0'],
							TwoFactorProviders2: { 0: null },
						});
					}
				}
				return jsonResp(200, {
					access_token: `jwt-${email}-${++seq}`,
					expires_in: 3600,
					token_type: 'Bearer',
					refresh_token: `refresh-${email}-${seq}`,
					Key: user.key,
					Kdf: user.kdf,
					KdfIterations: user.kdfIterations,
					scope: 'api offline_access',
				});
			}
			if (grantType === 'refresh_token') {
				const rt = form.get('refresh_token') || '';
				if (!rt.startsWith('refresh-')) {
					return jsonResp(400, { error: 'invalid_grant' });
				}
				return jsonResp(200, {
					access_token: `jwt-refreshed-${++seq}`,
					expires_in: 3600,
					token_type: 'Bearer',
					refresh_token: `refresh-rotated-${seq}`,
				});
			}
			return jsonResp(400, { error: 'unsupported_grant_type' });
		}

		// Authenticated /api/* routes
		const auth = headers.get('Authorization') || '';
		if (!auth.startsWith('Bearer jwt-')) {
			return jsonResp(401, { message: 'Unauthorized' });
		}

		if (method === 'GET' && path === '/api/sync') {
			if (failNextSyncWith401) {
				failNextSyncWith401 = false;
				return jsonResp(401, { message: 'Token expired' });
			}
			const firstUser = users.values().next().value;
			return jsonResp(200, {
				profile: {
					id: 'user-1',
					name: firstUser?.name ?? '',
					email: firstUser?.email ?? '',
					key: firstUser?.key ?? '',
					object: 'profile',
				},
				folders: Array.from(folders.values()),
				ciphers: Array.from(ciphers.values()),
				collections: [],
				policies: [],
				object: 'sync',
			});
		}

		if (method === 'POST' && path === '/api/folders') {
			const body = JSON.parse(bodyText);
			const id = `folder-${++seq}`;
			const folder = {
				id,
				name: body.name,
				revisionDate: new Date().toISOString(),
			};
			folders.set(id, folder);
			return jsonResp(200, folder);
		}

		if (method === 'PUT' && path.startsWith('/api/folders/')) {
			const id = path.slice('/api/folders/'.length);
			const body = JSON.parse(bodyText);
			const existing = folders.get(id);
			if (!existing) return jsonResp(404, { message: 'Not found' });
			const updated = { ...existing, name: body.name };
			folders.set(id, updated);
			return jsonResp(200, updated);
		}

		if (method === 'DELETE' && path.startsWith('/api/folders/')) {
			const id = path.slice('/api/folders/'.length);
			folders.delete(id);
			return jsonResp(200, {});
		}

		if (method === 'POST' && path === '/api/ciphers') {
			const body = JSON.parse(bodyText);
			const id = `cipher-${++seq}`;
			const created = {
				...body,
				id,
				creationDate: new Date().toISOString(),
				revisionDate: new Date().toISOString(),
				deletedDate: null,
			};
			ciphers.set(id, created);
			return jsonResp(200, created);
		}

		if (method === 'PUT' && /^\/api\/ciphers\/[^/]+\/delete$/.test(path)) {
			const id = path.split('/')[3];
			const existing = ciphers.get(id);
			if (!existing) return jsonResp(404, { message: 'Not found' });
			existing.deletedDate = new Date().toISOString();
			return jsonResp(200, {});
		}

		if (method === 'PUT' && /^\/api\/ciphers\/[^/]+\/restore$/.test(path)) {
			const id = path.split('/')[3];
			const existing = ciphers.get(id);
			if (!existing) return jsonResp(404, { message: 'Not found' });
			existing.deletedDate = null;
			return jsonResp(200, existing);
		}

		if (method === 'PUT' && path.startsWith('/api/ciphers/')) {
			const id = path.slice('/api/ciphers/'.length);
			const existing = ciphers.get(id);
			if (!existing) return jsonResp(404, { message: 'Not found' });
			const body = JSON.parse(bodyText);
			const updated = { ...existing, ...body, id };
			ciphers.set(id, updated);
			return jsonResp(200, updated);
		}

		if (method === 'DELETE' && path.startsWith('/api/ciphers/')) {
			const id = path.slice('/api/ciphers/'.length);
			ciphers.delete(id);
			return jsonResp(200, {});
		}

		return jsonResp(404, { message: `Unhandled ${method} ${path}` });
	};

	return {
		fetchImpl,
		namespacesSeen,
		ciphers,
		folders,
		trigger401OnNextSync() {
			failNextSyncWith401 = true;
		},
	};
}

describe('VaultCrypto (Zero-Knowledge Bitwarden Crypto)', () => {
	test('PBKDF2 Master Key, Master Password Hash, HKDF stretch, and EncString type-2 round-trip', async () => {
		const masterKey = await VaultCrypto.deriveMasterKey(
			'Correct-Horse-Battery-Staple!',
			'Alice@Example.com',
			10_000,
		);
		assert.equal(masterKey.length, 32);

		// Email normalization: case and surrounding whitespace do not change Master Key
		const masterKey2 = await VaultCrypto.deriveMasterKey(
			'Correct-Horse-Battery-Staple!',
			'  alice@example.com  ',
			10_000,
		);
		assert.deepEqual(masterKey, masterKey2);

		const hash = await VaultCrypto.deriveMasterPasswordHash(
			masterKey,
			'Correct-Horse-Battery-Staple!',
		);
		assert.equal(VaultCrypto.base64ToBytes(hash).length, 32);

		const stretched = await VaultCrypto.stretchMasterKey(masterKey);
		assert.equal(stretched.encKey.length, 32);
		assert.equal(stretched.macKey.length, 32);
		assert.notDeepEqual(stretched.encKey, stretched.macKey);

		const symKey = VaultCrypto.generateSymmetricKey();
		const wrapped = await VaultCrypto.wrapSymmetricKey(symKey, stretched);
		assert.match(wrapped, /^2\.[^|]+\|[^|]+\|[^|]+$/);

		const unwrapped = await VaultCrypto.unwrapSymmetricKey(wrapped, stretched);
		assert.deepEqual(unwrapped.raw, symKey.raw);

		const plain = 'Zero-Knowledge STomp Vault Secret 🔐';
		const enc = await VaultCrypto.encryptString(plain, symKey);
		assert.match(enc, /^2\.[^|]+\|[^|]+\|[^|]+$/);
		assert.equal(await VaultCrypto.decryptString(enc, symKey), plain);

		// Tampering with ciphertext must fail HMAC verification
		const [ivPart, ctPart, macPart] = enc.slice(2).split('|');
		const ctBytes = VaultCrypto.base64ToBytes(ctPart);
		ctBytes[0] ^= 0xff;
		const tampered = `2.${ivPart}|${VaultCrypto.bytesToBase64(ctBytes)}|${macPart}`;
		await assert.rejects(
			() => VaultCrypto.decryptString(tampered, symKey),
			/MAC verification failed/,
		);

		// Zeroing key overwrites all key bytes
		VaultCrypto.zeroKey(symKey);
		assert.ok(symKey.raw.every((b) => b === 0));
	});

	test('Encrypt/decrypt full cipher with Login, Passkey fido2Credentials, and Secure Note', async () => {
		const symKey = VaultCrypto.generateSymmetricKey();
		const encrypted = await VaultCrypto.encryptCipher(
			{
				type: CipherType.Login,
				name: 'GitHub',
				notes: 'Main dev account',
				favorite: true,
				login: {
					username: 'octocat',
					password: 'super-secret-password',
					totp: 'JBSWY3DPEHPK3PXP',
					uris: [
						{ uri: 'https://github.com/login', match: UriMatchType.Domain },
					],
					fido2Credentials: [
						{
							credentialId: 'cred-123',
							keyType: 'public-key',
							keyAlgorithm: 'ECDSA',
							keyCurve: 'P-256',
							keyValue: 'pkcs8-private-key',
							rpId: 'github.com',
							userHandle: 'handle-1',
							userName: 'octocat',
							counter: '0',
							rpName: 'GitHub',
							userDisplayName: 'Octocat',
							discoverable: 'true',
							creationDate: '2026-12-16T00:00:00.000Z',
						},
					],
				},
			},
			symKey,
		);

		assert.ok(encrypted.name.startsWith('2.'));
		assert.ok(encrypted.login?.password?.startsWith('2.'));
		assert.ok(encrypted.login?.fido2Credentials?.[0].keyValue.startsWith('2.'));

		const decrypted = await VaultCrypto.decryptCipher(
			{ ...encrypted, id: 'c-1' },
			symKey,
		);
		assert.equal(decrypted.name, 'GitHub');
		assert.equal(decrypted.login?.username, 'octocat');
		assert.equal(decrypted.login?.password, 'super-secret-password');
		assert.equal(decrypted.login?.totp, 'JBSWY3DPEHPK3PXP');
		assert.equal(decrypted.login?.uris?.[0].uri, 'https://github.com/login');
		assert.equal(decrypted.login?.fido2Credentials?.[0].rpId, 'github.com');
		assert.equal(
			decrypted.login?.fido2Credentials?.[0].keyValue,
			'pkcs8-private-key',
		);
	});

	test('RFC 6238 TOTP test vectors (SHA-1, SHA-256, SHA-512) and otpauth URI', async () => {
		// RFC 6238 Appendix B test secrets (Base32 encoded)
		const sha1Secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
		const sha256Secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA'; // 32 bytes
		const sha512Secret =
			'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA'; // 64 bytes

		const r1 = await VaultCrypto.generateTotp(sha1Secret, 59_000, {
			algorithm: 'SHA-1',
			digits: 8,
			period: 30,
		});
		assert.equal(r1.code, '94287082');
		assert.equal(r1.remainingSeconds, 1);

		const r2 = await VaultCrypto.generateTotp(sha1Secret, 1111111109_000, {
			algorithm: 'SHA-1',
			digits: 8,
			period: 30,
		});
		assert.equal(r2.code, '07081804');

		const r3 = await VaultCrypto.generateTotp(sha1Secret, 1234567890_000, {
			algorithm: 'SHA-1',
			digits: 8,
			period: 30,
		});
		assert.equal(r3.code, '89005924');

		const r256 = await VaultCrypto.generateTotp(sha256Secret, 59_000, {
			algorithm: 'SHA-256',
			digits: 8,
			period: 30,
		});
		assert.equal(r256.code, '46119246');

		const r512 = await VaultCrypto.generateTotp(sha512Secret, 59_000, {
			algorithm: 'SHA-512',
			digits: 8,
			period: 30,
		});
		assert.equal(r512.code, '90693936');

		// otpauth:// URI support (6-digit SHA-1)
		const uriRes = await VaultCrypto.generateTotp(
			`otpauth://totp/STomp:alice?secret=${sha1Secret}&digits=6&period=30`,
			59_000,
		);
		assert.equal(uriRes.code, '287082');
		assert.equal(uriRes.digits, 6);
		assert.equal(uriRes.remainingSeconds, 1);
	});

	test('Password & passphrase generator produces compliant, unbiased output', () => {
		const pw = VaultCrypto.generatePassword({
			length: 24,
			uppercase: true,
			lowercase: true,
			numbers: true,
			symbols: true,
			avoidAmbiguous: true,
		});
		assert.equal(pw.length, 24);
		assert.match(pw, /[A-Z]/);
		assert.match(pw, /[a-z]/);
		assert.match(pw, /[0-9]/);
		assert.match(pw, /[^a-zA-Z0-9]/);
		assert.doesNotMatch(pw, /[IlO01]/);
		assert.equal(VaultCrypto.evaluatePasswordStrength(pw).label, 'strong');

		const phrase = VaultCrypto.generatePassphrase({
			words: 5,
			separator: '-',
			capitalize: true,
			includeNumber: true,
		});
		const parts = phrase.split('-');
		assert.equal(parts.length, 5);
		assert.match(phrase, /\d/);
	});
});

describe('VaultClient (holyWisp 1.37.1 wire compat + offline local vault)', () => {
	test('register, login (with 2FA), sync, cipher/folder CRUD, 401 refresh, lock/unlock, and X-Vault-Namespace: stomp', async () => {
		const server = createMockHolyWispVault({
			require2fa: true,
			valid2faCode: '654321',
		});
		const storage = createMemoryStorage();
		const client = new VaultClient({
			serverUrl: 'https://vault.test/vault',
			fetchImpl: server.fetchImpl,
			storage,
		});

		assert.equal(client.getStatus().state, 'signed_out');
		assert.equal(client.getStatus().namespace, VAULT_NAMESPACE);

		// Register succeeds, then its automatic login hits 2FA challenge
		await assert.rejects(
			() =>
				client.register({
					email: 'alice@stomp.test',
					masterPassword: 'Master-Password-2026!',
					name: 'Alice',
					kdfIterations: 10_000,
				}),
			VaultTwoFactorRequiredError,
		);

		// Login with valid TOTP code succeeds
		const status = await client.login({
			email: 'alice@stomp.test',
			masterPassword: 'Master-Password-2026!',
			twoFactorToken: '654321',
			twoFactorProvider: 0,
		});
		assert.equal(status.state, 'unlocked');
		assert.equal(status.mode, 'remote');
		assert.equal(status.email, 'alice@stomp.test');

		// Create folder + cipher
		const folder = await client.createFolder('Work');
		assert.equal(folder.name, 'Work');

		const cipher = await client.createCipher({
			type: CipherType.Login,
			name: 'Example Corp',
			folderId: folder.id,
			favorite: true,
			login: {
				username: 'alice',
				password: 'weak',
				uris: [{ uri: 'https://example.com', match: UriMatchType.Domain }],
			},
		});
		assert.equal(cipher.name, 'Example Corp');
		assert.equal(cipher.login?.username, 'alice');

		// Server must only ever hold encrypted ciphertext (zero-knowledge!)
		const rawServerCipher = server.ciphers.get(cipher.id);
		assert.ok(rawServerCipher.name.startsWith('2.'));
		assert.ok(rawServerCipher.login.password.startsWith('2.'));

		// Update, soft-delete, restore, and 401 token auto-refresh on sync
		const updated = await client.updateCipher(cipher.id, {
			name: 'Example Corp Updated',
		});
		assert.equal(updated.name, 'Example Corp Updated');

		await client.deleteCipher(cipher.id, true);
		assert.equal(client.getCiphers().length, 0);

		await client.restoreCipher(cipher.id);
		assert.equal(client.getCiphers().length, 1);

		server.trigger401OnNextSync();
		const synced = await client.sync();
		assert.equal(synced.ciphers.length, 1);
		assert.equal(synced.folders.length, 1);

		// Password health detects weak password
		const health = client.getPasswordHealth();
		assert.equal(health.weak.length, 1);

		// Lock zeroes keys and hides decrypted ciphers; wrong password fails unlock
		client.lock();
		assert.equal(client.getStatus().state, 'locked');
		assert.equal(client.getCiphers().length, 0);
		await assert.rejects(
			() => client.unlock('wrong-password'),
			/Incorrect master password/,
		);

		await client.unlock('Master-Password-2026!');
		assert.equal(client.getStatus().state, 'unlocked');
		assert.equal(client.getCiphers().length, 1);

		// Hard delete & logout
		await client.deleteCipher(cipher.id, false);
		assert.equal(client.getCiphers().length, 0);

		// Every single HTTP call sent X-Vault-Namespace: stomp
		assert.ok(server.namespacesSeen.length > 0);
		assert.ok(server.namespacesSeen.every((ns) => ns === 'stomp'));

		await client.logout();
		assert.equal(client.getStatus().state, 'signed_out');
	});

	test('Offline local encrypted vault merges seamlessly into remote account on sign-in', async () => {
		const server = createMockHolyWispVault();
		const storage = createMemoryStorage();
		const client = new VaultClient({
			serverUrl: 'https://vault.test/vault',
			fetchImpl: server.fetchImpl,
			storage,
		});

		// Create offline local vault & save a credential without any server
		await client.setupLocalVault(
			'Local-Pass-123!',
			'offline@stomp.local',
			10_000,
		);
		assert.equal(client.getStatus().mode, 'local');
		await client.createCipher({
			type: CipherType.Login,
			name: 'Offline Site',
			favorite: false,
			login: {
				username: 'offline-user',
				password: 'Offline-Strong-Password!99',
				uris: [{ uri: 'https://offline.example' }],
			},
		});
		assert.equal(client.getCiphers().length, 1);

		// Register & sign into remote account -> local item automatically merges
		await client.register({
			email: 'merged@stomp.test',
			masterPassword: 'Remote-Pass-456!',
			kdfIterations: 10_000,
		});
		assert.equal(client.getStatus().mode, 'remote');
		assert.equal(client.getCiphers().length, 1);
		assert.equal(client.getCiphers()[0].name, 'Offline Site');
		assert.equal(server.ciphers.size, 1);
		client.destroy();
	});

	test('Strict namespace isolation prevents SystemYA and STomp vaults from intertwining', async () => {
		const storage = createMemoryStorage();
		const systemya = new VaultClient({
			namespace: 'systemya',
			storage,
		});
		await systemya.setupLocalVault('SysPass!', 'user@systemya.test', 10_000);
		await systemya.createCipher({
			type: CipherType.SecureNote,
			name: 'SystemYA Only Secret',
			favorite: false,
			secureNote: { type: 0 },
		});

		const stomp = new VaultClient({
			namespace: 'stomp',
			storage,
		});
		assert.equal(stomp.getStatus().state, 'signed_out');
		assert.equal(stomp.getCiphers().length, 0);
		systemya.destroy();
		stomp.destroy();
	});
});

describe('AutofillEngine (Origin / eTLD+1 URI Matching Security)', () => {
	const ciphers = [
		{
			id: '1',
			type: CipherType.Login,
			name: 'GitHub Main',
			favorite: false,
			login: {
				username: 'dev',
				password: 'pw1',
				uris: [{ uri: 'https://github.com/login', match: UriMatchType.Domain }],
			},
		},
		{
			id: '2',
			type: CipherType.Login,
			name: 'Subdomain Host Only',
			favorite: false,
			login: {
				username: 'sub',
				password: 'pw2',
				uris: [{ uri: 'https://app.example.co.uk', match: UriMatchType.Host }],
			},
		},
		{
			id: '3',
			type: CipherType.Login,
			name: 'Tenant A Pages',
			favorite: false,
			login: {
				username: 'tenanta',
				password: 'pw3',
				uris: [{ uri: 'https://alice.github.io', match: UriMatchType.Domain }],
			},
		},
		{
			id: '4',
			type: CipherType.Login,
			name: 'Never Match',
			favorite: false,
			login: {
				username: 'never',
				password: 'pw4',
				uris: [{ uri: 'https://github.com', match: UriMatchType.Never }],
			},
		},
	];

	test('registrable domain handles multi-part TLDs and shared hosting suffixes', () => {
		assert.equal(getRegistrableDomain('login.github.com'), 'github.com');
		assert.equal(getRegistrableDomain('app.example.co.uk'), 'example.co.uk');
		assert.equal(getRegistrableDomain('alice.github.io'), 'alice.github.io');
		assert.equal(getRegistrableDomain('127.0.0.1'), '127.0.0.1');
	});

	test('matches exact host & subdomain, blocks cross-domain and HTTP downgrade leaks', () => {
		// Exact & subdomain match
		const gh = matchCredentialsForUrl('https://gist.github.com/', ciphers);
		assert.deepEqual(
			gh.map((c) => c.id),
			['1'],
		);

		// Cross-domain phishing lookalikes MUST NOT match
		assert.deepEqual(
			matchCredentialsForUrl('https://evil-github.com/', ciphers),
			[],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://github.com.evil.org/', ciphers),
			[],
		);

		// Multi-tenant suffix isolation: bob.github.io MUST NOT get alice.github.io credentials
		assert.deepEqual(
			matchCredentialsForUrl('https://bob.github.io/', ciphers),
			[],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://alice.github.io/', ciphers).map(
				(c) => c.id,
			),
			['3'],
		);

		// HTTPS credential MUST NOT downgrade to insecure HTTP
		assert.deepEqual(
			matchCredentialsForUrl('http://github.com/login', ciphers),
			[],
		);

		// Host match only matches exact host
		assert.deepEqual(
			matchCredentialsForUrl('https://other.example.co.uk/', ciphers),
			[],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://app.example.co.uk/settings', ciphers).map(
				(c) => c.id,
			),
			['2'],
		);

		// Never-save host list blocks matching (including trailing-dot FQDN)
		assert.deepEqual(
			matchCredentialsForUrl('https://github.com/login', ciphers, [
				'github.com',
			]),
			[],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://github.com./login', ciphers, [
				'github.com',
			]),
			[],
		);
		assert.deepEqual(
			matchCredentialsForUrl(
				'https://app.example.co.uk./settings',
				ciphers,
			).map((c) => c.id),
			['2'],
		);

		// Non-HTTP(S) schemes never match
		assert.deepEqual(
			matchCredentialsForUrl('javascript:alert(1)', ciphers),
			[],
		);
	});
});
