import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadObservers() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualIntersectionObserver normalizes empty and whitespace rootMargin to 0px 0px 0px 0px', async () => {
	const { VirtualIntersectionObserver } = await loadObservers();
	const ioEmpty = new VirtualIntersectionObserver(() => {}, { rootMargin: '' });
	assert.equal(ioEmpty.rootMargin, '0px 0px 0px 0px');

	const ioWs = new VirtualIntersectionObserver(() => {}, {
		rootMargin: '   \t ',
	});
	assert.equal(ioWs.rootMargin, '0px 0px 0px 0px');

	assert.throws(
		() =>
			new VirtualIntersectionObserver(() => {}, {
				rootMargin: '1px 2px 3px 4px 5px',
			}),
		(err) => err.name === 'SyntaxError',
	);
	assert.throws(
		() => new VirtualIntersectionObserver(() => {}, { rootMargin: '10em' }),
		(err) => err.name === 'SyntaxError',
	);
});
