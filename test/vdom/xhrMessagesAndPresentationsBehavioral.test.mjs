import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('dom/xhrMessages: formats every XMLHttpRequest misuse message', async () => {
	const { xhrMessage } = await bundleAndImport('src/inject/dom/xhrMessages.ts');

	assert.match(xhrMessage('timeout'), /Timeouts cannot be set/);
	assert.match(xhrMessage('withCredentials'), /UNSENT or OPENED/);
	assert.match(
		xhrMessage('responseText', 'arraybuffer'),
		/'responseText'.*\(was 'arraybuffer'\)/,
	);
	assert.match(
		xhrMessage('responseXML', 'json'),
		/'responseXML'.*\(was 'json'\)/,
	);
	assert.match(xhrMessage('responseTypeLate'), /LOADING or DONE/);
	assert.match(xhrMessage('responseTypeSync'), /synchronous requests/);
	assert.match(
		xhrMessage('responseTypeValue', 'xml'),
		/'xml' is not a valid enum value/,
	);
	assert.match(xhrMessage('overrideMimeType'), /MimeType cannot be overridden/);
	assert.equal(
		xhrMessage('url'),
		"Failed to execute 'open' on 'XMLHttpRequest': Invalid URL",
	);
	assert.match(xhrMessage('open'), /must not set a response type or timeout/);
});

test('dom/presentations: learns, deduplicates, caps at 32, and tolerates bad JSON', async () => {
	const { presentationIds } = await bundleAndImport(
		'src/inject/dom/presentations.ts',
	);
	const map = new Map();
	const store = {
		stamps: {},
		getItem(k) {
			return map.has(k) ? map.get(k) : null;
		},
		setItem(k, v) {
			map.set(k, String(v));
		},
	};
	const client = { nativeKey: 'site-a' };
	const ids = presentationIds(client, store);

	class FakeConn {
		constructor(id) {
			this._id = id;
		}
		get id() {
			return this._id;
		}
	}

	assert.equal(ids.known('p-0'), false);
	const c0 = new FakeConn('p-0');
	assert.equal(ids.learn(c0), c0);
	assert.equal(ids.known('p-0'), true);
	assert.equal(ids.known('other'), false);

	// Fill past 32 entries: oldest drops off, re-learning p-0 keeps it at tail.
	ids.learn(new FakeConn('p-0'));
	for (let i = 1; i <= 32; i++) {
		ids.learn(new FakeConn(`p-${i}`));
	}
	assert.equal(ids.known('p-0'), false);
	assert.equal(ids.known('p-1'), true);
	assert.equal(ids.known('p-32'), true);

	// Corrupted JSON is treated as empty without throwing.
	map.set('$stomp$presentations:site-a', '{not json');
	assert.equal(ids.known('p-32'), false);
	ids.learn(new FakeConn('fresh'));
	assert.equal(ids.known('fresh'), true);
});
