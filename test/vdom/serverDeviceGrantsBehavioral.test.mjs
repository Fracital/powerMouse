import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-device-grants-entry.mjs`;
const bundle = `${outDir}server-device-grants.mjs`;

writeFileSync(
	entry,
	`export { usePermissionsRemote, grantDevice, deviceGrants, forgetDevice, deviceOp } from ${JSON.stringify(`${root}src/server/permissions.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	usePermissionsRemote,
	grantDevice,
	deviceGrants,
	forgetDevice,
	deviceOp,
} = await import(pathToFileURL(bundle).href);

test('permissions device grants isolate sites, merge services, and report remaining holders on forget', async () => {
	const db = new Map();
	usePermissionsRemote({
		get: async (_store, key) => db.get(key),
		put: async (_store, value, key) => {
			db.set(key, value);
		},
		delete: async (_store, key) => {
			db.delete(key);
		},
		getAll: async () => [...db.values()],
		getAllKeys: async () => [...db.keys()],
		getAllFromIndex: async () => [],
		clear: async () => db.clear(),
	});

	assert.equal(deviceOp('https://a.example', { op: 'states' }), null);
	assert.equal(
		deviceOp('https://a.example', { op: 'devices', kind: 'invalid' }),
		null,
	);

	await grantDevice('https://a.example', 'bluetooth', 'dev-1', [
		'battery_service',
	]);
	await grantDevice('https://a.example', 'bluetooth', 'dev-1', [
		'heart_rate',
		'battery_service',
	]);
	await grantDevice('https://b.example', 'bluetooth', 'dev-1', ['heart_rate']);

	const aDevices = await deviceGrants('https://a.example', 'bluetooth');
	assert.equal(aDevices.length, 1);
	assert.equal(aDevices[0].key, 'dev-1');
	assert.deepEqual(aDevices[0].services, ['battery_service', 'heart_rate']);

	// Forgetting on site A reports true because site B still holds dev-1
	assert.equal(
		await forgetDevice('https://a.example', 'bluetooth', 'dev-1'),
		true,
	);
	assert.deepEqual(await deviceGrants('https://a.example', 'bluetooth'), []);

	// Forgetting on site B reports false because no site holds dev-1 anymore
	assert.equal(
		await forgetDevice('https://b.example', 'bluetooth', 'dev-1'),
		false,
	);

	// deviceOp grant/devices/forget round-trip
	assert.equal(
		await deviceOp('https://c.example', {
			op: 'grant',
			kind: 'usb',
			key: 'u1',
			services: [],
		}),
		true,
	);
	assert.equal(
		(
			await deviceOp('https://c.example', {
				op: 'devices',
				kind: 'usb',
			})
		).length,
		1,
	);
	assert.equal(
		await deviceOp('https://c.example', {
			op: 'forget',
			kind: 'usb',
			key: 'u1',
		}),
		false,
	);
});
