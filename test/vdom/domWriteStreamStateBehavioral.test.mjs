import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWriteStream() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as WriteStream } from './src/inject/dom/WriteStream.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-ws-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/cloneNode$/ }, () => ({
						path: 'stub:cloneNode',
						namespace: 'stub',
					}));
					build.onLoad(
						{ filter: /^stub:cloneNode$/, namespace: 'stub' },
						() => ({
							contents: `
								export default function cloneRawNode(nodes) { return nodes; }
								export function inertDocumentOf(doc) { return doc; }
								export function parseHTMLContainer(html) {
									return { __html: html, childNodes: [] };
								}
								export function releaseMarkup() {}
							`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('WriteStream holds unfinished tags/comments across writes, exposes tail on take(), and resets cleanly', async () => {
	const { WriteStream } = await loadWriteStream();
	const client = {
		global: {
			document: {
				currentScript: null,
				createElement: () => ({
					append() {},
				}),
			},
		},
		innerHTMLOf: () => '<div id="x"></div>',
		rewriteInlineScripts: () => {},
	};

	const stream = new WriteStream(client);
	const doc = {};

	// Incomplete tag is held back until the closing '>' arrives.
	assert.equal(stream.write(doc, '<scr'), '');
	assert.equal(stream.take(doc), '<scr');

	// Reset clears pending state.
	assert.equal(stream.write(doc, '<!-- open'), '');
	stream.reset(doc);
	assert.equal(stream.take(doc), '');

	// Unclosed <head> with opens=true waits in preludeChunks until </head><body> arrive.
	assert.equal(stream.write(doc, '<!doctype html><head><title>a', true), '');
	const flushed = stream.take(doc);
	assert.equal(flushed.includes('<!doctype html>'), true);
	assert.equal(flushed.includes('<head'), true);
	// After take(), state is cleared.
	assert.equal(stream.take(doc), '');
});
