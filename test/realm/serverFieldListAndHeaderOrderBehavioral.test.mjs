import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('fieldList materializes lowercased sorted Headers entries as an array', () => {
	const { fieldList } = loadTs('src/server/fieldList.ts');

	const headers = new Headers([
		['X-Beta', '2'],
		['Accept', 'text/html'],
		['x-alpha', '1'],
	]);
	assert.deepEqual(fieldList(headers), [
		['accept', 'text/html'],
		['x-alpha', '1'],
		['x-beta', '2'],
	]);
	assert.deepEqual(fieldList(new Headers()), []);
});

test('headerOrder chromePriority and queueUrgency match Chrome defaults across destinations', () => {
	const { CHROME_ACCEPT_ENCODING, chromePriority, queueUrgency } = loadTs(
		'src/server/headerOrder.ts',
	);

	assert.equal(CHROME_ACCEPT_ENCODING, 'gzip, deflate, br, zstd');

	const nav = {
		navigation: true,
		destination: 'document',
		mode: 'navigate',
		method: 'GET',
	};
	assert.equal(chromePriority(nav), 'u=0, i');
	assert.equal(queueUrgency(nav), 0);

	const style = {
		navigation: false,
		destination: 'style',
		mode: 'no-cors',
		method: 'GET',
	};
	assert.equal(chromePriority(style), 'u=0');
	assert.equal(queueUrgency(style), 0);

	const font = {
		navigation: false,
		destination: 'font',
		mode: 'cors',
		method: 'GET',
	};
	assert.equal(chromePriority(font), 'u=0');
	assert.equal(queueUrgency(font), 0);

	const script = {
		navigation: false,
		destination: 'script',
		mode: 'no-cors',
		method: 'GET',
	};
	assert.equal(chromePriority(script), null);
	assert.equal(queueUrgency(script), 2);

	const sw = {
		navigation: false,
		destination: 'serviceworker',
		mode: 'same-origin',
		method: 'GET',
	};
	assert.equal(chromePriority(sw), null);
	assert.equal(queueUrgency(sw), 3);

	for (const dest of ['image', 'audio', 'video', 'track']) {
		const shape = {
			navigation: false,
			destination: dest,
			mode: 'no-cors',
			method: 'GET',
		};
		assert.equal(chromePriority(shape), 'i');
		assert.equal(queueUrgency(shape), 3);
	}

	for (const dest of ['report', 'sharedworker', 'worker']) {
		const shape = {
			navigation: false,
			destination: dest,
			mode: 'same-origin',
			method: 'GET',
		};
		assert.equal(chromePriority(shape), 'u=4, i');
		assert.equal(queueUrgency(shape), 4);
	}

	const fetchShape = {
		navigation: false,
		destination: '',
		mode: 'cors',
		method: 'GET',
	};
	assert.equal(chromePriority(fetchShape), 'u=1, i');
	assert.equal(queueUrgency(fetchShape), 1);
});
