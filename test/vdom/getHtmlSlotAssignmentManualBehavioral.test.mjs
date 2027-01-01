import test from 'node:test';
import assert from 'node:assert/strict';

const { VirtualDocument } = await import('../../dist/vdom.mjs');

test('getHTML emits shadowrootslotassignment="manual" when slotAssignment is manual', () => {
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	const manualHost = doc.createElement('div');
	const namedHost = doc.createElement('div');
	body.appendChild(manualHost);
	body.appendChild(namedHost);

	const manualSr = manualHost.attachShadow({
		mode: 'open',
		serializable: true,
		slotAssignment: 'manual',
	});
	const slotChild = doc.createElement('span');
	slotChild.textContent = 'ok';
	manualSr.appendChild(slotChild);

	const namedSr = namedHost.attachShadow({
		mode: 'open',
		serializable: true,
		slotAssignment: 'named',
	});
	const namedChild = doc.createElement('em');
	namedChild.textContent = 'def';
	namedSr.appendChild(namedChild);

	const html = body.getHTML({ serializableShadowRoots: true });
	assert.match(html, /shadowrootslotassignment="manual"/);
	assert.equal(
		(html.match(/shadowrootslotassignment=/g) ?? []).length,
		1,
		'named slotAssignment must omit shadowrootslotassignment',
	);
});
