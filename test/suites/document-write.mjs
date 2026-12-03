// Markup split over several document.write calls (a tag name, an attribute
// value, a script body, a style block, a comment, a textarea) must come out
// as the browser's own parser would see it: one element, with the inline
// script and the URLs rewritten. The fixture's /pages/docwrite.html writes
// each shape and records what the document ended up with.
// A page that replaced Set and Map before its first write is compared with
// the page loaded natively (/pages/docwrite-replaced.html).
import {
	done,
	FIXTURE,
	launch,
	ok,
	openDemo,
	PROXY,
	sleep,
	submitLanding,
} from '../lib.mjs';

const browser = await launch();
const page = await openDemo(browser);
await submitLanding(page, `${FIXTURE}pages/docwrite.html`);

const PAGE = `${FIXTURE}pages/docwrite.html`;
let dw = {};
for (let i = 0; i < 60; i++) {
	await sleep(250);
	const frame = page
		.frames()
		.findLast((f) => /\/stomp\/[\w-]+\/html\//.test(f.url()));
	try {
		dw = (await frame.evaluate(() => window.__dw)) || {};
	} catch (error) {
		dw = {};
	}
	if (dw.done) break;
}
ok('the page finished loading', dw.done === true, JSON.stringify(dw));

const rewritten = (key) => {
	const r = dw[key];
	ok(
		`${key} script ran rewritten`,
		Array.isArray(r) && r[0] === true && r[1] === PAGE,
		JSON.stringify(r),
	);
};
// '<scr' + 'ipt src=...></scr' + 'ipt>'
rewritten('ext');
// '<script>' + half the body + the rest and the end tag
rewritten('body');
// '<script>' + body, then '</script>' alone
rewritten('bodyEnd');
// '<scr' held while an about:blank child was written and closed
rewritten('inter');

ok(
	'an attribute value split across writes reads back whole',
	dw.splitAttr === '/pages/x.html',
	JSON.stringify(dw.splitAttr),
);
const requests = (dw.requests || []).map((name) => decodeURIComponent(name));
const raw = requests.filter((name) =>
	name.startsWith(`${new URL(PROXY).origin}/pages/`),
);
ok(
	'nothing was fetched from the proxy origin unrouted',
	raw.length === 0,
	raw.join(' '),
);
ok(
	'the image with a split src and the style url() were fetched routed',
	requests.includes(`${FIXTURE}pages/sprite.svg`),
	requests.join(' '),
);
ok(
	'a style block written in pieces applies',
	dw.styled === 'rgb(1, 2, 3)',
	JSON.stringify(dw.styled),
);
ok(
	'a complete write after a partial one keeps both',
	dw.wrap === 'c' && dw.inner === '/pages/y.html' && dw.after === true,
	JSON.stringify([dw.wrap, dw.inner, dw.after]),
);
ok(
	'a comment split across writes stays a comment',
	dw.afterComment === true && !/-->/.test(dw.bodyText || ''),
	JSON.stringify([dw.afterComment, dw.bodyText]),
);
ok(
	'a textarea written in pieces holds its text',
	dw.textarea === '<a href="/x">not a link</a>',
	JSON.stringify(dw.textarea),
);
ok(
	'writeln inside a tag and text split in data work',
	dw.ln === true && dw.p1 === 'hello',
	JSON.stringify([dw.ln, dw.p1]),
);
ok(
	'an element left open across writes holds the next write',
	JSON.stringify(dw.open) ===
		JSON.stringify(['ad', true, '/pages/z.html', true]),
	JSON.stringify(dw.open),
);
ok(
	'an end tag closes the element the writing script is in',
	JSON.stringify(dw.outside) === JSON.stringify([true, true]),
	JSON.stringify(dw.outside),
);
ok(
	'no tag fragments leaked into the body text',
	!/ipt>|">|<scr|\/fragment/.test(dw.bodyText || ''),
	JSON.stringify(dw.bodyText),
);
ok(
	'document.close() flushes a pending tail into the child as the browser would',
	dw.childTail === true && dw.childBody === '<p id="tail">x</p>',
	JSON.stringify([dw.childTail, dw.childBody]),
);
ok(
	'the opened child reads the parent page URL for location.href, document.URL and baseURI',
	JSON.stringify(dw.childURLs) === JSON.stringify([PAGE, PAGE, PAGE]),
	JSON.stringify(dw.childURLs),
);
const errors = [
	...(dw.errors || []),
	...page.errors.filter((e) => !/max cycles/.test(e)),
];
ok('no script errors', errors.length === 0, JSON.stringify(errors));

// dialing mode (docs/dialing.md): opening an about:blank child moves its
// real address to the parent's call page (outside config.directory). Before
// the fix, document.write into the child threw "Outside directory" (seen in
// Roblox's PerimeterX "Press and hold" challenge).
const dialTab = await openDemo(browser, `${PROXY}?nopool&mode=just-call-stomp`);
await submitLanding(dialTab, PAGE);
let dialDw = {};
for (let i = 0; i < 60; i++) {
	await sleep(250);
	for (const frame of dialTab.frames()) {
		try {
			const val = await frame.evaluate(() => window.__dw);
			if (val?.done) {
				dialDw = val;
				break;
			}
		} catch (error) {
			// not the page's frame
		}
	}
	if (dialDw.done) break;
}
ok(
	'dialing: the page finished loading',
	dialDw.done === true,
	JSON.stringify(dialDw),
);
ok(
	'dialing: document.open and write into an about:blank child work without "Outside directory"',
	dialDw.childTail === true && dialDw.childBody === '<p id="tail">x</p>',
	JSON.stringify([dialDw.childTail, dialDw.childBody, dialDw.errors]),
);
ok(
	'dialing: the opened child reads the parent page URL for location.href, document.URL and baseURI',
	JSON.stringify(dialDw.childURLs) === JSON.stringify([PAGE, PAGE, PAGE]),
	JSON.stringify(dialDw.childURLs),
);
const dialErrors = [
	...(dialDw.errors || []),
	...dialTab.errors.filter((e) => !/max cycles/.test(e)),
];
ok(
	'dialing: no script errors',
	dialErrors.length === 0,
	JSON.stringify(dialErrors),
);
await dialTab.close();

// a page that replaced Set and Map before its first write: the stream the
// inject parses writes with is made then (a deferred part), and none of
// its own state may be the page's classes, as the browser asks neither
const REPLACED = `${FIXTURE}pages/docwrite-replaced.html`;
const record = async (frames) => {
	for (let i = 0; i < 60; i++) {
		for (const frame of frames()) {
			const value = await frame
				.evaluate(() => window.__replaced ?? null)
				.catch(() => null);
			if (value) return value;
		}
		await sleep(250);
	}
	return null;
};
const nativeTab = await browser.newPage();
await nativeTab.goto(REPLACED);
const nativeReplaced = await record(() => [nativeTab.mainFrame()]);
await nativeTab.close();
const replacedTab = await openDemo(browser);
await submitLanding(replacedTab, REPLACED);
const proxiedReplaced = await record(() =>
	replacedTab.frames().filter((f) => /\/stomp\/[\w-]+\/html\//.test(f.url())),
);
ok(
	'a page that replaced Set and Map writes as natively, its classes asked nothing',
	!!nativeReplaced &&
		JSON.stringify(proxiedReplaced) === JSON.stringify(nativeReplaced),
	`native ${JSON.stringify(nativeReplaced)} proxied ${JSON.stringify(proxiedReplaced)}`,
);

await done(browser);
