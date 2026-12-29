import assert from 'node:assert/strict';
import test from 'node:test';
import { orbSniff, peekBody } from '../../src/server/orb.ts';

const enc = new TextEncoder();

test('orbSniff requires tag boundaries for HTML tag prefixes', () => {
	const plain = new Headers({ 'content-type': 'text/plain' });

	// True HTML tags (with whitespace, >, /, or EOF after the tag name) still block.
	assert.equal(orbSniff(plain, 200, enc.encode('<a href="/">hi</a>')), true);
	assert.equal(orbSniff(plain, 200, enc.encode('<b>bold</b>')), true);
	assert.equal(orbSniff(plain, 200, enc.encode('<br/>')), true);
	assert.equal(orbSniff(plain, 200, enc.encode('<p>hi</p>')), true);
	assert.equal(orbSniff(plain, 200, enc.encode('<div\nclass="x">')), true);
	assert.equal(orbSniff(plain, 200, enc.encode('<!DOCTYPE html>')), true);
	assert.equal(orbSniff(plain, 200, enc.encode('<script')), true);

	// Non-HTML tag-like prefixes must not false-positive as HTML.
	assert.equal(orbSniff(plain, 200, enc.encode('<apple>fruit</apple>')), false);
	assert.equal(
		orbSniff(plain, 200, enc.encode('<article>text</article>')),
		false,
	);
	assert.equal(orbSniff(plain, 200, enc.encode('<button>ok</button>')), false);
	assert.equal(orbSniff(plain, 200, enc.encode('<pre>code</pre>')), false);
	assert.equal(orbSniff(plain, 200, enc.encode('<divider/>')), false);
});

test('peekBody cancels cleanly while a pull read is pending', async () => {
	let resolvePendingRead;
	let cancelled = false;
	let chunkIndex = 0;

	const source = new ReadableStream({
		pull(controller) {
			if (chunkIndex === 0) {
				chunkIndex++;
				controller.enqueue(enc.encode('head'));
				return;
			}
			return new Promise((resolve) => {
				resolvePendingRead = () => {
					if (!cancelled) {
						controller.enqueue(enc.encode('tail'));
					}
					resolve();
				};
			});
		},
		cancel() {
			cancelled = true;
		},
	});

	const { head, body } = await peekBody(source, 4);
	assert.equal(new TextDecoder().decode(head), 'head');

	const reader = body.getReader();
	const first = await reader.read();
	assert.equal(first.done, false);
	assert.equal(new TextDecoder().decode(first.value), 'head');

	const pending = reader.read();
	await new Promise((resolve) => setTimeout(resolve, 10));
	await reader.cancel('aborted');
	assert.equal(cancelled, true);

	resolvePendingRead?.();
	await pending;
});
