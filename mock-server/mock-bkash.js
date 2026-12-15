#!/usr/bin/env node
// Mock bKash Tokenized Checkout server (v1.2.0-beta shapes) for local testing.
//
// Zero dependencies: plain Node.js (>= 18). Everything is kept in memory and
// is lost when the server stops.
//
//   node mock-server/mock-bkash.js
//
// Then in n8n, set the bKash credential to:
//   Environment:     Custom URL
//   Custom Base URL: http://localhost:4000
//   Username / Password / App Key / App Secret: the MOCK_* values below
//
// Settings (environment variables):
//   PORT                   default 4000
//   PUBLIC_URL             default http://localhost:<PORT>  (used in bkashURL links)
//   MOCK_USERNAME          default sandboxUser
//   MOCK_PASSWORD          default sandboxPass
//   MOCK_APP_KEY           default sandboxAppKey
//   MOCK_APP_SECRET        default sandboxAppSecret
//   TOKEN_TTL_SECONDS      default 3600 (set e.g. 60 to test token expiry fast)
//   GRANT_LIMIT_PER_HOUR   default 2 (grant+refresh calls allowed per hour; 0 = no limit)
//   EXPIRED_TOKEN_MODE     "401" (default) or "200"
//                          401 -> HTTP 401 {"message":"The incoming token has expired"}
//                          200 -> HTTP 200 {"statusCode":"2079","statusMessage":"Invalid App Token"}
//
// Test wallets on the payment page (same as the real bKash sandbox):
//   Success: 01770618575 01929918378 01770618576 01877722345 01619777282 01619777283
//   Insufficient balance: 01823074817     Debit block: 01823074818
//   OTP 123456, PIN 12121
//
// Status codes and messages follow the real API where known; a few error
// codes are approximations. Always re-test against the real sandbox.
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const PORT = Number(process.env.PORT || 4000);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const CREDS = {
	username: process.env.MOCK_USERNAME || 'sandboxUser',
	password: process.env.MOCK_PASSWORD || 'sandboxPass',
	appKey: process.env.MOCK_APP_KEY || 'sandboxAppKey',
	appSecret: process.env.MOCK_APP_SECRET || 'sandboxAppSecret',
};
const TOKEN_TTL = Number(process.env.TOKEN_TTL_SECONDS || 3600);
const GRANT_LIMIT = Number(process.env.GRANT_LIMIT_PER_HOUR ?? 2);
const EXPIRED_MODE = process.env.EXPIRED_TOKEN_MODE === '200' ? '200' : '401';

const OK_WALLETS = new Set([
	'01770618575',
	'01929918378',
	'01770618576',
	'01877722345',
	'01619777282',
	'01619777283',
]);
const FAIL_WALLETS = {
	'01823074817': { code: '2023', message: 'Insufficient Balance' },
	'01823074818': { code: '2029', message: 'Debit Block' },
};
const OTP = '123456';
const PIN = '12121';

// ---------------------------------------------------------------- state
const tokens = new Map(); // id_token -> { expiresAt }
const refreshTokens = new Set();
const grantLog = []; // timestamps of grant/refresh calls
const payments = new Map(); // paymentID -> record
const agreements = new Map(); // agreementID -> record
const transactions = new Map(); // trxID -> paymentID

// ---------------------------------------------------------------- helpers
const rand = (n) => crypto.randomBytes(n).toString('hex').toUpperCase();
const newPaymentId = () => `TR0011${rand(8)}`;
const newAgreementId = () => `TokenizedMerchant01${rand(6)}`;
const newTrxId = () => `${'ABCDEFGHJKLMNPQRSTUVWXYZ'[crypto.randomInt(24)]}${rand(4).slice(0, 9)}`;
const bkashTime = (d = new Date()) => {
	// bKash style: 2026-11-30T21:15:42:123 GMT+0600
	const t = new Date(d.getTime() + 6 * 3600 * 1000).toISOString().replace('Z', '');
	return `${t.slice(0, 19)}:${t.slice(20, 23)} GMT+0600`;
};
const ok = (extra) => ({ ...extra, statusCode: '0000', statusMessage: 'Successful' });
const err = (statusCode, statusMessage) => ({ statusCode, statusMessage });

function log(...args) {
	const ts = new Date().toLocaleTimeString();
	console.log(`[${ts}]`, ...args);
}

function send(res, status, body, headers = {}) {
	const isJson = typeof body !== 'string';
	res.writeHead(status, {
		'Content-Type': isJson ? 'application/json' : 'text/html; charset=utf-8',
		...headers,
	});
	res.end(isJson ? JSON.stringify(body) : body);
}

function readBody(req) {
	return new Promise((resolve) => {
		let data = '';
		req.on('data', (c) => (data += c));
		req.on('end', () => {
			const type = req.headers['content-type'] || '';
			if (!data) return resolve({});
			if (type.includes('application/x-www-form-urlencoded')) {
				return resolve(Object.fromEntries(new URLSearchParams(data)));
			}
			try {
				resolve(JSON.parse(data));
			} catch {
				resolve({ __invalidJson: true });
			}
		});
	});
}

function money(v) {
	const n = Number(v);
	return Number.isFinite(n) ? n : NaN;
}

function grantAllowed() {
	if (!GRANT_LIMIT) return true;
	const hourAgo = Date.now() - 3600 * 1000;
	while (grantLog.length && grantLog[0] < hourAgo) grantLog.shift();
	return grantLog.length < GRANT_LIMIT;
}

function issueToken() {
	grantLog.push(Date.now());
	const idToken = `mock.${rand(24)}`;
	const refreshToken = `mockrefresh.${rand(16)}`;
	tokens.set(idToken, { expiresAt: Date.now() + TOKEN_TTL * 1000 });
	refreshTokens.add(refreshToken);
	return ok({
		id_token: idToken,
		token_type: 'Bearer',
		expires_in: TOKEN_TTL,
		refresh_token: refreshToken,
	});
}

/** Returns null when the request is authorised, otherwise [httpStatus, body]. */
function checkAuth(req) {
	const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
	const appKey = req.headers['x-app-key'];
	if (!token) return [401, { message: 'Unauthorized' }];
	if (appKey !== CREDS.appKey) return [403, { message: 'Forbidden: invalid X-APP-Key' }];
	const t = tokens.get(token);
	if (!t) return [401, { message: 'Unauthorized' }];
	if (Date.now() > t.expiresAt) {
		return EXPIRED_MODE === '401'
			? [401, { message: 'The incoming token has expired' }]
			: [200, err('2079', 'Invalid App Token')];
	}
	return null;
}

function paymentView(p) {
	return {
		paymentID: p.paymentID,
		mode: p.mode,
		paymentCreateTime: p.paymentCreateTime,
		amount: p.amount,
		currency: p.currency,
		intent: p.intent,
		merchantInvoice: p.merchantInvoiceNumber,
		transactionStatus: p.transactionStatus,
		verificationStatus: p.transactionStatus === 'Completed' ? 'Complete' : 'Incomplete',
		payerReference: p.payerReference,
		...(p.agreementID ? { agreementID: p.agreementID } : {}),
		...(p.trxID ? { trxID: p.trxID, paymentExecuteTime: p.paymentExecuteTime } : {}),
		...(p.customerMsisdn ? { customerMsisdn: p.customerMsisdn } : {}),
	};
}

// ---------------------------------------------------------------- API handlers
const api = {
	'/tokenized/checkout/token/grant': async (req, body) => {
		if (req.headers.username !== CREDS.username || req.headers.password !== CREDS.password) {
			return [200, err('2001', 'Invalid username or password')];
		}
		if (body.app_key !== CREDS.appKey || body.app_secret !== CREDS.appSecret) {
			return [200, err('2001', 'Invalid App Key or App Secret')];
		}
		if (!grantAllowed()) {
			log(
				'!! GRANT LIMIT EXCEEDED: more than',
				GRANT_LIMIT,
				'grant/refresh calls in the last hour',
			);
			return [200, err('2079', 'Token grant limit exceeded. Merchant blocked for 1 hour (mock)')];
		}
		log('token granted');
		return [200, issueToken()];
	},

	'/tokenized/checkout/token/refresh': async (req, body) => {
		if (!refreshTokens.has(body.refresh_token)) {
			return [200, err('2001', 'Invalid refresh token')];
		}
		if (!grantAllowed()) {
			return [200, err('2079', 'Token grant limit exceeded. Merchant blocked for 1 hour (mock)')];
		}
		refreshTokens.delete(body.refresh_token);
		log('token refreshed');
		return [200, issueToken()];
	},

	'/tokenized/checkout/create': async (req, body) => {
		const mode = String(body.mode || '');
		const callbackURL = String(body.callbackURL || '');
		if (!callbackURL) return [200, err('2065', 'Mandatory field missing: callbackURL')];
		if (!body.payerReference) return [200, err('2065', 'Mandatory field missing: payerReference')];

		const paymentID = newPaymentId();
		const base = {
			paymentID,
			mode,
			callbackURL,
			payerReference: String(body.payerReference),
			paymentCreateTime: bkashTime(),
			bkashURL: `${PUBLIC_URL}/pay/${paymentID}`,
		};

		if (mode === '0000') {
			payments.set(paymentID, { ...base, kind: 'agreement', transactionStatus: 'Initiated' });
			log('agreement create', paymentID);
			return [
				200,
				ok({
					paymentID,
					bkashURL: base.bkashURL,
					callbackURL,
					successCallbackURL: `${callbackURL}?paymentID=${paymentID}&status=success`,
					failureCallbackURL: `${callbackURL}?paymentID=${paymentID}&status=failure`,
					cancelledCallbackURL: `${callbackURL}?paymentID=${paymentID}&status=cancel`,
					payerReference: base.payerReference,
					agreementStatus: 'Initiated',
					agreementCreateTime: base.paymentCreateTime,
				}),
			];
		}

		if (mode !== '0011' && mode !== '0001') {
			return [200, err('2065', `Invalid mode "${mode}"`)];
		}
		const amount = money(body.amount);
		if (!(amount > 0)) return [200, err('2007', 'Invalid amount')];
		if (body.currency !== 'BDT') return [200, err('2008', 'Invalid currency')];
		if (body.intent !== 'sale') return [200, err('2065', 'Invalid intent')];
		if (!body.merchantInvoiceNumber) {
			return [200, err('2065', 'Mandatory field missing: merchantInvoiceNumber')];
		}
		let agreement;
		if (mode === '0001') {
			agreement = agreements.get(String(body.agreementID || ''));
			if (!agreement || agreement.agreementStatus !== 'Completed') {
				return [200, err('2014', 'Invalid agreement ID or agreement not active')];
			}
		}

		const record = {
			...base,
			kind: 'payment',
			amount: amount.toFixed(2),
			currency: 'BDT',
			intent: 'sale',
			merchantInvoiceNumber: String(body.merchantInvoiceNumber),
			transactionStatus: 'Initiated',
			agreementID: agreement?.agreementID,
			presetWallet: agreement?.customerMsisdn,
			refunds: [],
		};
		payments.set(paymentID, record);
		log('payment create', paymentID, record.amount, 'BDT');
		return [
			200,
			ok({
				paymentID,
				bkashURL: record.bkashURL,
				callbackURL,
				successCallbackURL: `${callbackURL}?paymentID=${paymentID}&status=success`,
				failureCallbackURL: `${callbackURL}?paymentID=${paymentID}&status=failure`,
				cancelledCallbackURL: `${callbackURL}?paymentID=${paymentID}&status=cancel`,
				amount: record.amount,
				intent: record.intent,
				currency: record.currency,
				paymentCreateTime: record.paymentCreateTime,
				transactionStatus: 'Initiated',
				merchantInvoiceNumber: record.merchantInvoiceNumber,
				...(agreement ? { agreementID: agreement.agreementID } : {}),
			}),
		];
	},

	'/tokenized/checkout/execute': async (req, body) => {
		const p = payments.get(String(body.paymentID || ''));
		if (!p) return [200, err('2056', 'Invalid Payment State')];
		if (p.executed) return [200, err('2117', 'Payment execution already been called before')];
		if (p.walletStatus === 'failed') {
			p.executed = true;
			p.transactionStatus = 'Failed';
			return [200, err(p.failCode, p.failMessage)];
		}
		if (p.walletStatus !== 'authorized') {
			return [200, err('2056', 'Invalid Payment State (customer has not completed payment)')];
		}
		p.executed = true;

		if (p.kind === 'agreement') {
			const agreementID = newAgreementId();
			const a = {
				agreementID,
				payerReference: p.payerReference,
				customerMsisdn: p.customerMsisdn,
				agreementStatus: 'Completed',
				agreementCreateTime: p.paymentCreateTime,
				agreementExecuteTime: bkashTime(),
			};
			agreements.set(agreementID, a);
			p.transactionStatus = 'Completed';
			log('agreement execute', agreementID);
			return [200, ok({ paymentID: p.paymentID, ...a })];
		}

		p.trxID = newTrxId();
		p.paymentExecuteTime = bkashTime();
		p.transactionStatus = 'Completed';
		transactions.set(p.trxID, p.paymentID);
		log('payment execute', p.paymentID, 'trxID', p.trxID);
		return [
			200,
			ok({
				paymentID: p.paymentID,
				customerMsisdn: p.customerMsisdn,
				payerReference: p.payerReference,
				paymentExecuteTime: p.paymentExecuteTime,
				trxID: p.trxID,
				transactionStatus: 'Completed',
				amount: p.amount,
				currency: p.currency,
				intent: p.intent,
				merchantInvoiceNumber: p.merchantInvoiceNumber,
				...(p.agreementID ? { agreementID: p.agreementID } : {}),
			}),
		];
	},

	'/tokenized/checkout/payment/status': async (req, body) => {
		const p = payments.get(String(body.paymentID || ''));
		if (!p || p.kind !== 'payment') return [200, err('2056', 'Invalid Payment ID')];
		return [200, ok(paymentView(p))];
	},

	'/tokenized/checkout/agreement/status': async (req, body) => {
		const a = agreements.get(String(body.agreementID || ''));
		if (!a) return [200, err('2014', 'Invalid agreement ID')];
		return [200, ok({ ...a, agreementVoidTime: a.agreementVoidTime })];
	},

	'/tokenized/checkout/agreement/cancel': async (req, body) => {
		const a = agreements.get(String(body.agreementID || ''));
		if (!a) return [200, err('2014', 'Invalid agreement ID')];
		if (a.agreementStatus === 'Cancelled') return [200, err('2015', 'Agreement already cancelled')];
		a.agreementStatus = 'Cancelled';
		a.agreementVoidTime = bkashTime();
		log('agreement cancel', a.agreementID);
		return [
			200,
			ok({
				paymentID: a.agreementID,
				agreementID: a.agreementID,
				payerReference: a.payerReference,
				agreementVoidTime: a.agreementVoidTime,
				agreementStatus: 'Cancelled',
			}),
		];
	},

	'/tokenized/checkout/general/searchTransaction': async (req, body) => {
		const paymentID = transactions.get(String(body.trxID || ''));
		const p = paymentID && payments.get(paymentID);
		if (!p) return [200, err('2080', 'Invalid trxID / transaction not found')];
		return [
			200,
			ok({
				trxID: p.trxID,
				initiationTime: p.paymentCreateTime,
				completedTime: p.paymentExecuteTime,
				transactionType: 'bKash Tokenized Checkout via API',
				customerMsisdn: p.customerMsisdn,
				transactionStatus: p.transactionStatus,
				amount: p.amount,
				currency: p.currency,
				organizationShortCode: '50022',
			}),
		];
	},

	'/tokenized/checkout/payment/refund': async (req, body) => {
		const p = payments.get(String(body.paymentID || ''));
		if (!p || p.kind !== 'payment' || p.trxID !== body.trxID) {
			return [200, { errorCode: '2071', errorMessage: 'Invalid paymentID or trxID' }];
		}
		// Refund status: paymentID + trxID only.
		if (body.amount === undefined) {
			const last = p.refunds[p.refunds.length - 1];
			if (!last) return [200, { errorCode: '2072', errorMessage: 'No refund found' }];
			return [200, last];
		}
		const amount = money(body.amount);
		const refunded = p.refunds.reduce((s, r) => s + Number(r.amount), 0);
		if (!(amount > 0) || amount + refunded > Number(p.amount) + 1e-9) {
			return [200, { errorCode: '2074', errorMessage: 'Refund amount exceeds the paid amount' }];
		}
		if (!body.sku || !body.reason) {
			return [200, { errorCode: '2065', errorMessage: 'Mandatory field missing: sku or reason' }];
		}
		const refund = {
			completedTime: bkashTime(),
			transactionStatus: 'Completed',
			originalTrxID: p.trxID,
			refundTrxID: newTrxId(),
			amount: amount.toFixed(2),
			currency: 'BDT',
			charge: '0.00',
		};
		p.refunds.push(refund);
		log('refund', p.trxID, refund.amount, 'BDT');
		return [200, refund];
	},
};

// ---------------------------------------------------------------- pages
const page = (title, inner) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
body{font-family:system-ui,sans-serif;background:#f6f6f8;margin:0;color:#222}
.top{background:#e2136e;color:#fff;padding:14px 20px;font-weight:700}
.top small{font-weight:400;opacity:.85;margin-left:8px}
.card{max-width:420px;margin:30px auto;background:#fff;border-radius:12px;padding:24px;box-shadow:0 2px 10px #0001}
label{display:block;font-size:13px;margin:14px 0 4px;color:#555}
input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #ccc;border-radius:8px;font-size:16px}
.row{display:flex;gap:10px;margin-top:20px}
button{flex:1;padding:11px;border:0;border-radius:8px;font-size:15px;cursor:pointer}
.pay{background:#e2136e;color:#fff}.cancel{background:#eee}
.amt{font-size:28px;font-weight:700;margin:6px 0}
.muted{color:#777;font-size:13px}.err{color:#c00;margin-top:10px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #eee;padding:6px;text-align:left}
</style></head><body><div class="top">bKash <small>MOCK sandbox — no real money</small></div>${inner}</body></html>`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function payPage(p, error = '') {
	const isAgreement = p.kind === 'agreement';
	return page(
		'bKash Mock Payment',
		`<div class="card">
<div class="muted">${isAgreement ? 'Link your bKash account (agreement)' : `Invoice ${esc(p.merchantInvoiceNumber)}`}</div>
${isAgreement ? '' : `<div class="amt">৳ ${esc(p.amount)}</div>`}
<form method="post" action="/pay/${esc(p.paymentID)}">
<label>bKash account number</label><input name="wallet" value="${esc(p.presetWallet || '01770618575')}" ${p.presetWallet ? 'readonly' : ''}>
${p.presetWallet ? '' : '<label>Verification code (OTP)</label><input name="otp" value="123456">'}
<label>PIN</label><input name="pin" type="password" value="12121">
${error ? `<div class="err">${esc(error)}</div>` : ''}
<div class="row"><button class="cancel" name="action" value="cancel">Cancel</button>
<button class="pay" name="action" value="confirm">Confirm</button></div>
</form>
<p class="muted">Success wallets: 01770618575, 01929918378 …<br>Insufficient balance: 01823074817 · Debit block: 01823074818<br>OTP 123456 · PIN 12121</p>
</div>`,
	);
}

function redirectToCallback(res, p, status) {
	const target = new URL(p.callbackURL);
	target.searchParams.set('paymentID', p.paymentID);
	target.searchParams.set('status', status);
	target.searchParams.set('signature', rand(8).toLowerCase());
	log(`customer ${status}`, p.paymentID, '-> redirect to callback');
	res.writeHead(302, { Location: target.toString() });
	res.end();
}

async function handlePayPage(req, res, paymentID) {
	const p = payments.get(paymentID);
	if (!p) return send(res, 404, page('Not found', '<div class="card">Unknown paymentID</div>'));
	if (p.walletStatus) {
		return send(
			res,
			200,
			page(
				'Done',
				`<div class="card">This payment was already processed (${esc(p.walletStatus)}).</div>`,
			),
		);
	}
	if (req.method === 'GET') return send(res, 200, payPage(p));

	const form = await readBody(req);
	if (form.action === 'cancel') {
		p.walletStatus = 'cancelled';
		p.transactionStatus = 'Cancelled';
		return redirectToCallback(res, p, 'cancel');
	}
	const wallet = String(form.wallet || p.presetWallet || '').trim();
	if (!p.presetWallet && String(form.otp || '') !== OTP)
		return send(res, 200, payPage(p, 'Wrong OTP (use 123456)'));
	if (String(form.pin || '') !== PIN) return send(res, 200, payPage(p, 'Wrong PIN (use 12121)'));

	p.customerMsisdn = wallet;
	const fail = FAIL_WALLETS[wallet];
	if (fail && p.kind === 'payment') {
		p.walletStatus = 'failed';
		p.failCode = fail.code;
		p.failMessage = fail.message;
		p.transactionStatus = 'Failed';
		return redirectToCallback(res, p, 'failure');
	}
	if (!OK_WALLETS.has(wallet) && !fail) {
		return send(res, 200, payPage(p, 'This wallet is not a sandbox test wallet'));
	}
	p.walletStatus = 'authorized';
	return redirectToCallback(res, p, 'success');
}

function dashboard() {
	const rows = [...payments.values()]
		.reverse()
		.map(
			(p) =>
				`<tr><td>${esc(p.paymentID)}</td><td>${esc(p.kind)}</td><td>${esc(p.amount || '-')}</td><td>${esc(p.transactionStatus)}</td><td>${esc(p.trxID || '')}</td><td><a href="/pay/${esc(p.paymentID)}">page</a></td></tr>`,
		)
		.join('');
	return page(
		'Mock bKash',
		`<div class="card" style="max-width:900px">
<h3>Mock bKash server is running</h3>
<p class="muted">Base URL for the n8n credential: <b>${esc(PUBLIC_URL)}</b><br>
Username <b>${esc(CREDS.username)}</b> · Password <b>${esc(CREDS.password)}</b> · App Key <b>${esc(CREDS.appKey)}</b> · App Secret <b>${esc(CREDS.appSecret)}</b><br>
Token lifetime ${TOKEN_TTL}s · grant limit ${GRANT_LIMIT || 'off'}/hour (used ${grantLog.length}) · expired token → HTTP ${EXPIRED_MODE}</p>
<table><tr><th>paymentID</th><th>type</th><th>amount</th><th>status</th><th>trxID</th><th></th></tr>${rows || '<tr><td colspan="6" class="muted">No payments yet</td></tr>'}</table>
</div>`,
	);
}

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url, PUBLIC_URL);
		// Accept paths with or without a version prefix, e.g. /v1.2.0-beta/tokenized/...
		const path = url.pathname.replace(/^\/v[^/]+(?=\/tokenized\/)/, '').replace(/\/+$/, '');

		if (req.method === 'GET' && (path === '' || path === '/')) return send(res, 200, dashboard());
		const payMatch = path.match(/^\/pay\/([^/]+)$/);
		if (payMatch) return handlePayPage(req, res, decodeURIComponent(payMatch[1]));

		const handler = api[path];
		if (!handler) return send(res, 404, { message: `Not found: ${path}` });
		if (req.method !== 'POST') return send(res, 405, { message: 'Method not allowed' });

		const body = await readBody(req);
		if (body.__invalidJson) return send(res, 400, { message: 'Invalid JSON body' });

		const isToken = path.startsWith('/tokenized/checkout/token/');
		if (!isToken) {
			const denied = checkAuth(req);
			if (denied) {
				log(`auth rejected (${denied[0]})`, path, denied[1].message || denied[1].statusMessage);
				return send(res, denied[0], denied[1]);
			}
		}
		const [status, out] = await handler(req, body);
		return send(res, status, out);
	} catch (e) {
		log('internal error', e);
		return send(res, 500, { message: 'Mock server error', detail: String(e) });
	}
});

if (require.main === module) {
	server.listen(PORT, () => {
		console.log(`\n  Mock bKash server running at ${PUBLIC_URL}`);
		console.log('  n8n credential → Environment: Custom URL');
		console.log(`    Custom Base URL: ${PUBLIC_URL}`);
		console.log(`    Username: ${CREDS.username}   Password: ${CREDS.password}`);
		console.log(`    App Key:  ${CREDS.appKey}   App Secret: ${CREDS.appSecret}`);
		console.log(
			`  Token lifetime: ${TOKEN_TTL}s   Grant limit: ${GRANT_LIMIT || 'off'}/hour   Expired token → HTTP ${EXPIRED_MODE}`,
		);
		console.log(`  Dashboard: ${PUBLIC_URL}/\n`);
	});
}

module.exports = { server, CREDS };
