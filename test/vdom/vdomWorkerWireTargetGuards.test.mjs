import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, marker, length) {
	const index = source.indexOf(marker);
	assert.notEqual(index, -1, `missing marker: ${marker}`);
	return source.slice(index, index + length);
}

test('vdom/vdomWorker.ts guards media, bitmap, canvas, and ws wireTarget.postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	const mediaBody = sliceAfter(source, "type: 'STOMP_MEDIA_CMD',", 180);
	assert.match(mediaBody, /\},\s*transfer,\s*\);\s*\}\s*catch\s*\{/);

	const bitmapBody = sliceAfter(
		source,
		'opcode: WIRE_OP.CANVAS_FRAME,\n\t\t\t\t\t\t\ttabId: this.tabId,\n\t\t\t\t\t\t\tnodeId,\n\t\t\t\t\t\t\tbitmap,',
		220,
	);
	assert.match(
		bitmapBody,
		/\[bitmap\],\s*\);\s*\}\s*catch\s*\{[\s\S]*close\?\.\(\);/,
	);

	const canvasBody = sliceAfter(source, "type: 'STOMP_CANVAS_FRAME',", 220);
	assert.match(canvasBody, /\[transferBuf\],\s*\);\s*\}\s*catch\s*\{/);

	const wsBody = sliceAfter(source, "op: 'ws_send',", 220);
	assert.match(wsBody, /\[transferBuf\],\s*\);\s*\}\s*catch\s*\{/);
});
