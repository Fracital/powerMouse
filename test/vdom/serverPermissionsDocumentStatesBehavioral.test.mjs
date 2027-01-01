import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPermissions() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					usePermissionsRemote,
					documentStates,
					decide,
					settle,
					deviceSalt,
					forgetDeviceIds,
				} from './src/server/permissions.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function makeRemoteDb() {
	const map = new Map();
	return {
		map,
		get: async (store, key) => map.get(`${store}\0${key}`),
		put: async (store, value, key) => {
			map.set(`${store}\0${key}`, value);
		},
		delete: async (store, key) => {
			map.delete(`${store}\0${key}`);
		},
		getAll: async () => [],
		getAllKeys: async () => [],
		clear: async (store) => {
			for (const k of [...map.keys()]) {
				if (k.startsWith(`${store}\0`)) map.delete(k);
			}
		},
	};
}

test('permissions documentStates returns prompt defaults and copies doc features', async () => {
	const { usePermissionsRemote, documentStates } = await loadPermissions();
	usePermissionsRemote(makeRemoteDb());

	const plain = await documentStates('https://a.example', null);
	assert.equal(plain.site, 'https://a.example');
	assert.equal(plain.features, null);
	assert.equal(plain.states.geolocation, 'prompt');

	const doc = {
		features: new Map([['geolocation', false]]),
		allFeatures: new Map([['publickey-credentials-get', false]]),
	};
	const withDoc = await documentStates('https://a.example', doc);
	assert.equal(withDoc.features.geolocation, false);
	assert.equal(withDoc.features['publickey-credentials-get'], false);
});

test('permissions decide and settle enforce blocked/prompt/ask/conflict flows', async () => {
	const { usePermissionsRemote, decide, settle } = await loadPermissions();
	usePermissionsRemote(makeRemoteDb());

	// real === 'denied' returns blocked
	assert.deepEqual(
		await decide(
			'https://a.example',
			'geolocation',
			'denied',
			async () => true,
		),
		{ decision: 'blocked' },
	);

	// real === 'prompt' issues a token and blocks concurrent different-site ask
	const promptDec = await decide(
		'https://a.example',
		'geolocation',
		'prompt',
		async () => true,
	);
	assert.equal(promptDec.decision, 'browser');
	assert.equal(typeof promptDec.token, 'string');
	assert.deepEqual(
		await decide(
			'https://b.example',
			'geolocation',
			'prompt',
			async () => true,
		),
		{ decision: 'dismissed' },
	);

	// settle records granted for site a
	await settle('https://a.example', 'geolocation', promptDec.token, 'granted');
	assert.deepEqual(
		await decide(
			'https://a.example',
			'geolocation',
			'denied',
			async () => false,
		),
		{ decision: 'granted' },
	);

	// real === 'granted' calls ask() for a new site and persists denial
	assert.deepEqual(
		await decide(
			'https://b.example',
			'geolocation',
			'granted',
			async () => null,
		),
		{ decision: 'dismissed' },
	);
	assert.deepEqual(
		await decide(
			'https://b.example',
			'geolocation',
			'granted',
			async () => false,
		),
		{ decision: 'denied' },
	);
	assert.deepEqual(
		await decide(
			'https://b.example',
			'geolocation',
			'granted',
			async () => true,
		),
		{ decision: 'denied' },
	);
});
