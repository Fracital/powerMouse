import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadRealm() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualBlob } from './src/realm/mdnWebPlatform.ts';
				export { VirtualFileReader } from './src/realm/mdnWave3Platform.ts';
				export { VirtualPermissions } from './src/realm/mdnIndexedDbAndWorkers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('VirtualFileReader fires progress while readyState is LOADING and load/loadend while DONE', async () => {
	const { VirtualBlob, VirtualFileReader } = await loadRealm();
	const reader = new VirtualFileReader();
	const states = [];
	reader.addEventListener('loadstart', () =>
		states.push(['loadstart', reader.readyState]),
	);
	reader.addEventListener('progress', () =>
		states.push(['progress', reader.readyState]),
	);
	reader.addEventListener('load', () =>
		states.push(['load', reader.readyState]),
	);
	const done = new Promise((resolve) => {
		reader.addEventListener('loadend', () => {
			states.push(['loadend', reader.readyState]);
			resolve();
		});
	});
	reader.readAsText(new VirtualBlob(['hello']));
	await done;
	assert.deepEqual(states, [
		['loadstart', VirtualFileReader.LOADING],
		['progress', VirtualFileReader.LOADING],
		['load', VirtualFileReader.DONE],
		['loadend', VirtualFileReader.DONE],
	]);
	assert.equal(reader.result, 'hello');
});

test('VirtualPermissions.query resolves known permissions and rejects unknown names with TypeError', async () => {
	const { VirtualPermissions } = await loadRealm();
	const perms = new VirtualPermissions('https://example.test');
	const status = await perms.query({ name: 'notifications' });
	assert.equal(status.state, 'prompt');
	await assert.rejects(() => perms.query({ name: 'bogus-perm' }), TypeError);
	perms.setPermission('custom-test-perm', 'granted');
	const custom = await perms.query({ name: 'custom-test-perm' });
	assert.equal(custom.state, 'granted');
});
