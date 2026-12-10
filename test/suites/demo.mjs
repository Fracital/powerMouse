// The demo end to end: landing, a proxied page, the address bar, Back, Home,
// and a reload that restores the proxied page from the address's token.
import { execFileSync } from 'node:child_process';
import {
	activeFrame,
	done,
	launch,
	ok,
	omni,
	openDemo,
	screenshot,
	sleep,
	submitOmni,
	waitActive,
} from '../lib.mjs';

const browser = await launch();
const page = await openDemo(browser);

ok(
	'landing ready',
	(await page.textContent('#logMsg')) === 'Ready',
	await page.textContent('#logMsg'),
);
ok(
	'uptime shown',
	/\d+ hours, \d+ minutes/.test(await page.textContent('#uptime')),
	await page.textContent('#uptime'),
);
ok('quick links rendered', (await page.$$('.btn-fancy')).length === 4);
// the commits panel
await page
	.waitForFunction(
		() =>
			document.querySelectorAll('#commitList li').length > 0 ||
			document.getElementById('commitsNote').textContent.trim() !==
				'Loading commits from GitHub',
		null,
		{ timeout: 20000 },
	)
	.catch(() => {});
const commits = await page.evaluate(() => ({
	items: document.querySelectorAll('#commitList li').length,
	note: document.getElementById('commitsNote').textContent.trim(),
	shas: [...document.querySelectorAll('.commitSha')].map((c) => c.textContent),
}));
const fit = () =>
	page.evaluate(() => {
		const list = document.getElementById('commitList');
		const shown = [...list.children].filter(
			(li) => !li.classList.contains('hidden'),
		);
		const bottom = list.getBoundingClientRect().bottom;
		return {
			shown: shown.length,
			hidden: list.children.length - shown.length,
			overflow: list.scrollHeight - list.clientHeight,
			cut: shown.filter((li) => li.getBoundingClientRect().bottom > bottom + 1)
				.length,
			lastMarked: shown.length
				? shown[shown.length - 1].classList.contains('last')
				: null,
		};
	});
// the server answers from its own checkout's git log, so GitHub's rate
// limit (60 an hour per address) never empties the list
const head = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
	encoding: 'utf8',
}).trim();
ok(
	"latest commits shown from the checkout's git log, newest first",
	commits.items > 0 &&
		commits.shas.every((sha) => /^[0-9a-f]{7}$/.test(sha)) &&
		commits.shas[0] === head,
	JSON.stringify({ head, ...commits }),
);
if (commits.items > 0) {
	const fitted = await fit();
	ok(
		'the commit list shows whole rows only, with no scrollbar',
		fitted.shown > 0 &&
			fitted.overflow <= 0 &&
			fitted.cut === 0 &&
			fitted.lastMarked,
		JSON.stringify(fitted),
	);
}
await screenshot(page, 'landing');

await page.fill('#mainForm input[name=url]', 'en.wikipedia.org/wiki/Web_proxy');
await page.click('#mainForm button');
await waitActive(
	page,
	() => document.querySelector('#firstHeading')?.textContent?.length > 0,
);
ok(
	'browser view shown',
	!(await page.$eval('#browser', (e) => e.classList.contains('hidden'))),
);
await sleep(1500);
ok(
	'omnibox shows real url',
	(await omni(page)).startsWith('https://en.wikipedia.org/wiki/'),
	await omni(page),
);
// the address names no page: a token (`?N`), whose page only this browser
// tab's sessionStorage knows
const addressed = await page.evaluate(() => ({
	search: location.search,
	hash: location.hash,
	kept: JSON.parse(sessionStorage.getItem('stomp-demo:session') ?? 'null')
		?.tokens?.[location.search.slice(1)]?.url,
}));
ok(
	'the address is a token, its page kept in sessionStorage',
	/^\?\d+$/.test(addressed.search) &&
		!addressed.hash &&
		String(addressed.kept).startsWith('https://en.wikipedia.org/wiki/'),
	JSON.stringify(addressed),
);
await screenshot(page, 'browsing');

// click a link inside the frame, then Back
const start = await omni(page);
const frame = await activeFrame(page);
await frame.evaluate((from) => {
	const a = [...document.links].find(
		(x) =>
			/^https:\/\/en\.wikipedia\.org\/wiki\/[^:#?]+$/.test(x.href) &&
			x.href !== from.split('#')[0] &&
			!/Main_Page/.test(x.href),
	);
	a.click();
}, start);
await page.waitForFunction(
	(b) => document.querySelector('#omni input').value !== b,
	start,
	{ timeout: 30000 },
);
const after = await omni(page);
ok(
	'in-frame link updates omnibox',
	after.startsWith('https://en.wikipedia.org/wiki/'),
	after,
);
await page.click('#back');
await page
	.waitForFunction(
		(b) => document.querySelector('#omni input').value === b,
		start,
		{ timeout: 30000 },
	)
	.then(
		() => ok('back button', true),
		(error) => ok('back button', false, error.message),
	);

await submitOmni(page, 'example.com');
await waitActive(page, () => document.title === 'Example Domain').then(
	() => ok('omnibox navigation', true),
	(error) => ok('omnibox navigation', false, error.message),
);
await page.click('#home');
ok(
	'home shows landing',
	!(await page.$eval('#landing', (e) => e.classList.contains('hidden'))),
);

// a reload restores the proxied page from the token
await page.fill('#mainForm input[name=url]', 'example.org');
await page.click('#mainForm button');
await page.waitForFunction(() => /^\?\d+$/.test(location.search), null, {
	timeout: 30000,
});
await page.reload();
await waitActive(page, () => document.title === 'Example Domain').then(
	() => ok('reload restores proxied page', true),
	(error) => ok('reload restores proxied page', false, error.message),
);

// the demo's own links (Fork us on GitHub, the repository, a commit) keep
// obfuscated `#` hrefs in the DOM and open in the proxy, never in the real browser
for (const [name, selector, expectedPrefix] of [
	['Fork us on GitHub', '.gitFork', 'https://github.com/Fracital/powerMouse'],
	[
		'the repository link',
		'#commitsRepo',
		'https://github.com/Fracital/powerMouse',
	],
	['a commit', '.commit', 'https://github.com/Fracital/powerMouse/commit/'],
]) {
	if (!(await page.$(selector))) continue; // no commits offline
	await page.click('#home');
	await sleep(300);
	const rawHref = await page.$eval(selector, (node) =>
		(node.closest('a') || node).getAttribute('href'),
	);
	ok(`${name} href is obfuscated in the DOM`, rawHref === '#', rawHref);
	const pages = page.context().pages().length;
	await page.click(selector);
	// the address bar ends on the link's URL; the frame may report the page it
	// is leaving first, so wait for the end, not a fixed time
	await page
		.waitForFunction(
			(prefix) =>
				document.querySelector('#omni input.omnibox').value.startsWith(prefix),
			expectedPrefix,
			{ timeout: 15000 },
		)
		.catch(() => {});
	const shown = await page.evaluate(() => ({
		omni: document.querySelector('#omni input.omnibox').value,
		browser: !document.getElementById('browser').classList.contains('hidden'),
	}));
	ok(
		`${name} opens in the proxy, not the real browser`,
		shown.browser &&
			shown.omni.startsWith(expectedPrefix) &&
			page.context().pages().length === pages,
		JSON.stringify({ expectedPrefix, ...shown }),
	);
}

await page.setViewportSize({ width: 390, height: 800 });
await page.click('#home');
await sleep(300);
if (commits.items > 0) {
	const fitted = await fit();
	ok(
		'on a phone the commit list refits to whole rows, with no scrollbar',
		fitted.shown > 0 &&
			fitted.overflow <= 0 &&
			fitted.cut === 0 &&
			fitted.lastMarked,
		JSON.stringify(fitted),
	);
}
await screenshot(page, 'mobile');

await done(browser, page.errors.filter((e) => !e.includes('404')).slice(0, 5));
