import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMembrane() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/realm/membrane.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/membrane.ts behavioral', () => {
	test('isBoundaryPrimitive and extractSafeErrorMessage handle primitives, shapes, and throwing getters', async () => {
		const { isBoundaryPrimitive, extractSafeErrorMessage } =
			await loadMembrane();

		assert.equal(isBoundaryPrimitive(undefined), true);
		assert.equal(isBoundaryPrimitive(null), true);
		assert.equal(isBoundaryPrimitive(true), true);
		assert.equal(isBoundaryPrimitive(42), true);
		assert.equal(isBoundaryPrimitive('ok'), true);
		assert.equal(isBoundaryPrimitive(10n), true);
		assert.equal(isBoundaryPrimitive(Symbol('s')), true);

		assert.equal(isBoundaryPrimitive({}), false);
		assert.equal(isBoundaryPrimitive([]), false);
		assert.equal(
			isBoundaryPrimitive(() => {}),
			false,
		);

		assert.equal(extractSafeErrorMessage('boom'), 'boom');
		assert.equal(extractSafeErrorMessage(null), 'null');
		assert.equal(extractSafeErrorMessage(undefined), 'undefined');
		assert.equal(extractSafeErrorMessage(404), '404');
		assert.equal(
			extractSafeErrorMessage({ name: 'RangeError', message: 'bad index' }),
			'RangeError: bad index',
		);
		assert.equal(extractSafeErrorMessage({ message: 'only msg' }), 'only msg');
		assert.equal(extractSafeErrorMessage({ name: 'OnlyName' }), 'OnlyName');

		const throwingError = {};
		Object.defineProperty(throwingError, 'message', {
			get() {
				throw new Error('trap');
			},
		});
		assert.equal(
			extractSafeErrorMessage(throwingError),
			'Cross-realm exception',
		);
	});

	test('CallableMembrane wraps functions bidirectionally, enforces boundaries, caches identity, and disposes', async () => {
		const { CallableMembrane, createHostMembraneAdapter } =
			await loadMembrane();

		const host = createHostMembraneAdapter('host');
		const realm = createHostMembraneAdapter('sandbox');
		const debugEvents = [];
		const membrane = new CallableMembrane(host, realm, (ev) => {
			debugEvents.push(ev);
		});

		assert.equal(membrane.wrapForHost('hello'), 'hello');
		assert.equal(membrane.wrapForRealm(123), 123);
		assert.throws(
			() => membrane.wrapForHost({ secret: true }),
			/non-callable objects cannot cross from realm to host/,
		);
		assert.throws(
			() => membrane.wrapForRealm([1, 2, 3]),
			/non-callable objects cannot cross from host to realm/,
		);

		function addThree(a, b, c) {
			return a + b + c;
		}
		const wrappedA = membrane.wrapForHost(addThree);
		const wrappedB = membrane.wrapForHost(addThree);
		assert.equal(wrappedA, wrappedB);
		assert.equal(wrappedA.name, 'wrapped addThree');
		assert.equal(wrappedA.length, 3);
		assert.equal(wrappedA(1, 2, 3), 6);

		// Fast paths for 0, 1, 2, and general path for 4 args and callbacks.
		const zero = membrane.wrapForHost(() => 'zero');
		assert.equal(zero(), 'zero');
		const one = membrane.wrapForHost((x) => x * 2);
		assert.equal(one(7), 14);
		const two = membrane.wrapForHost((a, b) => `${a}:${b}`);
		assert.equal(two('k', 'v'), 'k:v');
		const four = membrane.wrapForHost((a, b, c, d) => a + b + c + d);
		assert.equal(four(1, 2, 3, 4), 10);

		const withCb = membrane.wrapForHost((cb) => cb(21));
		assert.equal(
			withCb((n) => n * 2),
			42,
		);

		const returnsFn = membrane.wrapForHost(() => (x) => x + 1);
		const inner = returnsFn();
		assert.equal(typeof inner, 'function');
		assert.equal(inner(9), 10);

		assert.throws(
			() => withCb({ bad: 1 }),
			/arguments must be primitives or callable functions/,
		);
		const returnsObj = membrane.wrapForHost(() => ({ leak: true }));
		assert.throws(
			() => returnsObj(),
			/return value from sandbox must be primitive or callable/,
		);

		const throwsPlain = membrane.wrapForHost(() => {
			throw new Error('realm boom');
		});
		assert.throws(
			() => throwsPlain(),
			(err) =>
				err instanceof TypeError &&
				err.message === 'Cross-realm error: Error: realm boom',
		);
		assert.equal(debugEvents.length, 1);
		assert.equal(debugEvents[0].realmId, 'sandbox');
		assert.equal(debugEvents[0].direction, 'realm-to-host');

		const hostThrows = membrane.wrapForRealm(() => {
			throw new DOMException('denied', 'SecurityError');
		});
		assert.throws(
			() => hostThrows(),
			(err) =>
				err instanceof DOMException &&
				err.name === 'SecurityError' &&
				err.message === 'denied',
		);
		assert.equal(debugEvents.length, 2);
		assert.equal(debugEvents[1].direction, 'host-to-realm');

		// Realm adapter without DOMExceptionCtor falls back to TypeError carrying name and code.
		class RealmTypeError extends TypeError {}
		const bareRealm = {
			...createHostMembraneAdapter('bare'),
			TypeErrorCtor: RealmTypeError,
			DOMExceptionCtor: undefined,
		};
		const bareMembrane = new CallableMembrane(host, bareRealm, () => {
			throw new Error('debug hook failure');
		});
		const converted = bareMembrane.toRealmError({
			name: 'QuotaExceededError',
			message: 'full',
			code: 22,
		});
		assert.equal(converted instanceof RealmTypeError, true);
		assert.equal(converted.name, 'QuotaExceededError');
		assert.equal(converted.code, 22);
		assert.equal(converted.message, 'full');

		membrane.dispose();
		assert.throws(() => wrappedA(1, 2, 3), /has been disposed/);
	});
});
