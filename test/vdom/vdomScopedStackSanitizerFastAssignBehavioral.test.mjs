import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { withScopedStackSanitizer } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('withScopedStackSanitizer fast assign/restore preserves value, non-enumerability, and custom descriptors', () => {
	const origDesc = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
	try {
		delete Error.prepareStackTrace;
		assert.equal(
			withScopedStackSanitizer(() => 42),
			42,
		);
		assert.equal(Error.prepareStackTrace, undefined);
		assert.equal(Object.keys(Error).includes('prepareStackTrace'), false);

		// Repeated call uses fast assign/restore path
		assert.equal(
			withScopedStackSanitizer(() => typeof Error.prepareStackTrace),
			'function',
		);
		assert.equal(Error.prepareStackTrace, undefined);

		// Custom host function is preserved and restored
		const customFn = (err) => `custom:${err.message}`;
		Object.defineProperty(Error, 'prepareStackTrace', {
			value: customFn,
			writable: true,
			enumerable: false,
			configurable: true,
		});
		assert.equal(
			withScopedStackSanitizer(() => typeof Error.prepareStackTrace),
			'function',
		);
		assert.equal(Error.prepareStackTrace, customFn);

		// Guest replacing prepareStackTrace inside callback is not clobbered
		const guestFn = () => 'guest';
		withScopedStackSanitizer(() => {
			Error.prepareStackTrace = guestFn;
		});
		assert.equal(Error.prepareStackTrace, guestFn);

		// Enumerable custom descriptor falls back cleanly and restores descriptor
		Object.defineProperty(Error, 'prepareStackTrace', {
			value: customFn,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		withScopedStackSanitizer(() => 1);
		const afterDesc = Object.getOwnPropertyDescriptor(
			Error,
			'prepareStackTrace',
		);
		assert.equal(afterDesc.value, customFn);
		assert.equal(afterDesc.enumerable, true);
	} finally {
		if (origDesc) {
			Object.defineProperty(Error, 'prepareStackTrace', origDesc);
		} else {
			delete Error.prepareStackTrace;
		}
	}
});
