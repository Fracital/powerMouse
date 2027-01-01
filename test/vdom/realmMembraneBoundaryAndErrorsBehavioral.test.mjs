import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMembrane() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				CallableMembrane,
				createHostMembraneAdapter,
				extractSafeErrorMessage,
				isBoundaryPrimitive,
			} from './src/realm/membrane.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('isBoundaryPrimitive and extractSafeErrorMessage handle primitives, objects, and hostile getters', async () => {
	const { extractSafeErrorMessage, isBoundaryPrimitive } = await loadMembrane();

	for (const val of [
		undefined,
		null,
		true,
		false,
		0,
		42,
		NaN,
		'ok',
		12n,
		Symbol('s'),
	]) {
		assert.equal(isBoundaryPrimitive(val), true);
	}
	for (const val of [{}, [], () => 1, new Date(), /re/]) {
		assert.equal(isBoundaryPrimitive(val), false);
	}

	assert.equal(extractSafeErrorMessage('boom'), 'boom');
	assert.equal(extractSafeErrorMessage(null), 'null');
	assert.equal(extractSafeErrorMessage(undefined), 'undefined');
	assert.equal(extractSafeErrorMessage(404), '404');
	assert.equal(extractSafeErrorMessage(new TypeError('bad')), 'TypeError: bad');
	assert.equal(extractSafeErrorMessage({ message: 'only msg' }), 'only msg');
	assert.equal(extractSafeErrorMessage({ name: 'OnlyName' }), 'OnlyName');

	const hostile = Object.defineProperty({}, 'message', {
		get() {
			throw new Error('getter threw');
		},
	});
	assert.equal(extractSafeErrorMessage(hostile), 'Cross-realm exception');
});

test('CallableMembrane wraps callables, rejects objects, converts errors, and enforces dispose', async () => {
	const { CallableMembrane, createHostMembraneAdapter } = await loadMembrane();
	const events = [];
	const host = createHostMembraneAdapter('host');
	const realm = createHostMembraneAdapter('realm-1');
	const membrane = new CallableMembrane(host, realm, (ev) => {
		events.push(ev);
		throw new Error('debug hook failure must be swallowed');
	});

	assert.equal(membrane.wrapForHost('hi'), 'hi');
	assert.equal(membrane.wrapForRealm(7), 7);
	assert.throws(() => membrane.wrapForHost({ a: 1 }), TypeError);
	assert.throws(() => membrane.wrapForRealm([1]), TypeError);

	const add = (a, b) => a + b;
	const wrappedA = membrane.wrapForHost(add);
	const wrappedB = membrane.wrapForHost(add);
	assert.equal(wrappedA, wrappedB);
	assert.equal(wrappedA(3, 4), 7);

	const converted = membrane.toHostError(new RangeError('out of range'));
	assert.ok(converted instanceof TypeError);
	assert.match(converted.message, /RangeError: out of range/);
	assert.equal(events.length, 1);
	assert.equal(events[0].direction, 'realm-to-host');
	assert.equal(events[0].realmId, 'realm-1');

	const domErr = membrane.toHostError(
		new DOMException('denied', 'SecurityError'),
	);
	assert.equal(domErr.name, 'SecurityError');
	assert.equal(domErr.message, 'denied');

	membrane.dispose();
	assert.throws(() => wrappedA(1, 2), TypeError);
});
