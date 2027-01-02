/**
 * Chrome's interstitial for a form an https page submits to http at the
 * top level ("Form is not secure", chrome-error://chromewebdata/ natively,
 * measured in Chrome 152): nothing is sent until the user picks "Send
 * anyway", which submits the same fields to `routed` (the plain document
 * route, which goes out as is), or "Go back".
 */

const escapeHTML = (text: string): string => {
	const len = text.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (text.charCodeAt(i)) {
			case 38:
				rep = '&amp;';
				break;
			case 60:
				rep = '&lt;';
				break;
			case 62:
				rep = '&gt;';
				break;
			case 34:
				rep = '&quot;';
				break;
			case 39:
				rep = '&#39;';
				break;
			default:
				continue;
		}
		out += text.slice(last, i) + rep;
		last = i + 1;
	}
	return last === 0 ? text : out + text.slice(last);
};

const FORM_RESPONSE_INIT: ResponseInit = {
	status: 200,
	headers: {
		'content-type': 'text/html; charset=utf-8',
		'cache-control': 'no-store',
	},
};

/** the fields a submission carries, when its body is one the page can send again (no files) */
export async function formFields(
	request: Request,
): Promise<[string, string][] | null> {
	const rawVerb = request.method;
	const verb =
		rawVerb === 'GET' ||
		rawVerb === 'POST' ||
		rawVerb === 'HEAD' ||
		rawVerb === 'PUT' ||
		rawVerb === 'OPTIONS'
			? rawVerb
			: rawVerb.toUpperCase();
	if (verb === 'GET' || verb === 'HEAD') return [];
	const type = request.headers.get('content-type') ?? '';
	const semi = type.indexOf(';');
	const essence = (semi === -1 ? type : type.slice(0, semi))
		.trim()
		.toLowerCase();
	if (
		essence !== 'application/x-www-form-urlencoded' &&
		essence !== 'multipart/form-data'
	)
		return null;
	try {
		const fields: [string, string][] = [];
		for (const [name, value] of await request.clone().formData())
			if (typeof value === 'string') fields.push([name, value]);
			else return null;
		return fields;
	} catch (error) {
		return null;
	}
}

export function insecureFormPage(
	routed: string,
	method: string,
	fields: [string, string][] | null,
	enctype: string,
): Response {
	let send = '';
	if (fields !== null) {
		let inputs = '';
		for (let i = 0; i < fields.length; i++) {
			const field = fields[i]!;
			inputs += `<input type="hidden" name="${escapeHTML(field[0])}" value="${escapeHTML(field[1])}">`;
		}
		send = `<form method="${method.toUpperCase() === 'GET' ? 'get' : 'post'}" action="${escapeHTML(routed)}" enctype="${escapeHTML(enctype)}">${inputs}<button type="submit" id="proceed-button">Send anyway</button></form>`;
	}
	return new Response(
		`<!doctype html><html dir="ltr" lang="en"><head><meta charset="utf-8"><meta name="viewport" content="initial-scale=1, minimum-scale=1, width=device-width"><title>Form is not secure</title><style>body{font-family:system-ui,sans-serif;color:#202124;margin:0;padding:14vh 24px 0}main{max-width:600px;margin:0 auto}h1{font-size:1.6em;font-weight:normal;line-height:1.25}p{line-height:1.6;font-size:15px}.nav{display:flex;gap:12px;justify-content:flex-end;margin-top:48px}button{font:inherit;font-size:14px;border-radius:4px;padding:8px 16px;cursor:pointer}#primary-button{background:#1a73e8;color:#fff;border:0}#proceed-button{background:#fff;color:#1a73e8;border:1px solid #dadce0}</style></head><body><main><h1>The information you&rsquo;re about to submit is not secure</h1><p>Because this form is being submitted using a connection that&rsquo;s not secure, your information will be visible to others.</p><div class="nav">${send}<button id="primary-button" type="button" onclick="history.back()">Go back</button></div></main></body></html>`,
		FORM_RESPONSE_INIT,
	);
}
