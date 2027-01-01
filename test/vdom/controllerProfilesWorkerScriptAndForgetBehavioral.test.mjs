import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadProfiles() {
	const built = await esbuild.build({
		entryPoints: ['src/controller/profiles.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('profileWorker returns empty for default profile and persists a valid worker name for named profiles', async (t) => {
	const store = new Map();
	const origLS = globalThis.localStorage;
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (k) => (store.has(k) ? store.get(k) : null),
			setItem: (k, v) => store.set(k, String(v)),
			removeItem: (k) => store.delete(k),
		},
	});
	t.after(() => {
		if (origLS === undefined) delete globalThis.localStorage;
		else
			Object.defineProperty(globalThis, 'localStorage', {
				configurable: true,
				value: origLS,
			});
	});

	const { profileWorker, serviceWorkerScript } = await loadProfiles();

	assert.equal(profileWorker(''), '');

	const q1 = profileWorker('tor');
	const p1 = new URLSearchParams(q1);
	assert.equal(p1.get('profile'), 'tor');
	const workerName = p1.get('worker');
	assert.ok(workerName && /^[a-z0-9]{8,32}$/.test(workerName));

	// Second call reuses the persisted worker name.
	assert.equal(profileWorker('tor'), q1);

	const script = serviceWorkerScript(
		'https://proxy.example/stomp/',
		{ serviceWorker: 'sw.js' },
		'tor',
	);
	assert.equal(script.pathname, '/stomp/sw.js');
	assert.equal(script.searchParams.get('profile'), 'tor');
	assert.equal(script.searchParams.get('worker'), workerName);
});

test('forgetProfile rejects empty default profile', async () => {
	const { forgetProfile } = await loadProfiles();
	await assert.rejects(
		() => forgetProfile(''),
		/The default profile cannot be forgotten/,
	);
});
