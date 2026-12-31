import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundlePresentations() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/presentations.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeStore(
	initial = {},
	{ throwOnGet = false, throwOnSet = false } = {},
) {
	const data = new Map(Object.entries(initial));
	const stamps = { tag: 'stamps' };
	return {
		data,
		store: {
			stamps,
			getItem(key) {
				if (throwOnGet) throw new Error('denied');
				return data.get(key) ?? null;
			},
			setItem(key, value) {
				if (throwOnSet) throw new Error('quota');
				data.set(key, value);
			},
		},
	};
}

function makeConnection(id) {
	class FakeConnection {
		get id() {
			return this._id;
		}
	}
	const conn = new FakeConnection();
	conn._id = id;
	return conn;
}

test('presentationIds learns, deduplicates, returns connection, and isolates by nativeKey', async () => {
	const { presentationIds } = await bundlePresentations();
	const { store, data } = makeStore();

	const idsA = presentationIds({ nativeKey: 'site-a' }, store);
	const idsB = presentationIds({ nativeKey: 'site-b' }, store);

	assert.equal(idsA.known('p1'), false);
	const conn1 = makeConnection('p1');
	assert.equal(idsA.learn(conn1), conn1);
	assert.equal(idsA.known('p1'), true);
	assert.equal(idsB.known('p1'), false);

	// Re-learning moves id to end without duplicating
	const conn2 = Object.create(Object.getPrototypeOf(conn1));
	conn2._id = 'p2';
	idsA.learn(conn2);
	const conn1Again = Object.create(Object.getPrototypeOf(conn1));
	conn1Again._id = 'p1';
	idsA.learn(conn1Again);
	assert.deepEqual(JSON.parse(data.get('$stomp$presentations:site-a')), [
		'p2',
		'p1',
	]);
});

test('presentationIds caps stored ids at 32 dropping oldest entries', async () => {
	const { presentationIds } = await bundlePresentations();
	const { store, data } = makeStore();
	const ids = presentationIds({ nativeKey: 'cap' }, store);

	const proto = Object.getPrototypeOf(makeConnection('x'));
	for (let i = 0; i < 35; i++) {
		const c = Object.create(proto);
		c._id = `id-${i}`;
		ids.learn(c);
	}

	const stored = JSON.parse(data.get('$stomp$presentations:cap'));
	assert.equal(stored.length, 32);
	assert.equal(stored[0], 'id-3');
	assert.equal(stored[31], 'id-34');
	assert.equal(ids.known('id-0'), false);
	assert.equal(ids.known('id-3'), true);
});

test('presentationIds handles corrupt JSON and throwing storage gracefully', async () => {
	const { presentationIds } = await bundlePresentations();

	const corrupt = makeStore({ '$stomp$presentations:k1': '{not-json' });
	assert.equal(
		presentationIds({ nativeKey: 'k1' }, corrupt.store).known('a'),
		false,
	);

	const nonArray = makeStore({ '$stomp$presentations:k2': '{"a":1}' });
	assert.equal(
		presentationIds({ nativeKey: 'k2' }, nonArray.store).known('a'),
		false,
	);

	const broken = makeStore({}, { throwOnGet: true, throwOnSet: true });
	const ids = presentationIds({ nativeKey: 'k3' }, broken.store);
	assert.equal(ids.known('a'), false);
	const conn = makeConnection('a');
	assert.equal(ids.learn(conn), conn);
});
