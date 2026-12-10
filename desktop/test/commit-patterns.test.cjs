const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { COMMIT_PATTERNS, isCommitName, plainName, normalizeName, looksLikeCommit, isActionUrl, isReadOnlyScript, isReadOnlyCdp } = require('../src/commit-patterns.cjs');

const COMMITS = ['Place order', 'Place your order', 'Pay', 'Buy now', 'Buy-now', 'buy_now', 'Purchase', 'Confirm and pay', 'Complete booking', 'Book now', 'Reserve',
  'Request to book', 'Confirm order', 'Submit order', 'Order now', 'Send', 'Post', 'Publish', 'Submit', 'Easy Apply', 'Delete', 'Subscribe', 'Donate', 'Transfer',
  'Jetzt bezahlen', 'Kauf abschließen', 'Valider la commande', 'Réserver', 'Realizar pedido', '注文を確定する',
  'Complete reservation', 'Confirm reservation', 'Confirm', 'Confirm payment', 'Make payment', 'Reply', 'Comment', 'Remove', 'Schedule Event', 'Place bid', 'Close account',
  'Pay with Google Pay now', 'Confirm email and pay',
  'Update password', 'Change password', 'Change your email address', 'Update e-mail', 'Cancel subscription', 'Cancel your membership', 'Cancel order',
  'Withdraw', 'Cash out', 'Wire funds', 'Transferir', 'Überweisen', 'Virement', '送金', '出金',
  'Disable 2FA', 'Turn off two-factor', 'Turn off two-factor authentication', 'Disable two-step verification', 'Deactivate account', 'Close my account',
  'Revoke access', 'Checkout', 'Secure checkout', 'Unsubscribe', 'Start free trial', 'Start your 14-day free trial', 'Approve',
  'Passwort ändern', 'Changer le mot de passe', 'Cancelar suscripción', 'Cerrar la cuenta', 'Konto schließen', '注文を確定', 'パスワードを変更', '解約', '退会'];
const LOOK_ALIKES = ['Add to cart', 'Send code', 'Send me a verification code', 'Pay with Google Pay', 'Pay with PayPal', 'Purchase history', 'Delete filter', 'Remove filter', 'Brand filter, remove',
  'Confirm email', 'Confirm password', 'Confirm your e-mail address', 'Address book', 'Comments', 'Replies', 'Booking details', 'Buy it again', 'Book a demo', 'Subscribe & Save', 'Subscribe and save', 'Repay', 'Sendung verfolgen',
  'Cancel', 'Close', 'Order history', 'Approved', 'Approval', 'Unsubscribed', 'Withdrawals', 'Wireless', 'Continue to checkout', 'Proceed to checkout', 'Go to checkout',
  'Free trial', 'Forgot password', 'Password', 'Two-factor authentication', 'Turn off notifications', 'Deactivated users', 'Cancelar', 'Annuler', 'Abbrechen',
  'Sign up', 'Invite', 'Share', 'Upgrade', 'Install', 'Allow', 'Apply now'];
const EXACT_EXCEPTIONS = ['  BUY IT AGAIN\t', 'buy-it-again', 'buy_it_again', 'Buy\u00a0it\u2003again',
  '\tBOOK A DEMO  ', 'book-a-demo', 'subscribe-&-save', '  SUBSCRIBE_AND_SAVE\n', 'Subscribe\u202fand\u3000save'];
const ADVERSE_EXCEPTIONS = ['Buy it again now', 'Buy it again2', 'Buy it agains', 'Instant Buy it again',
  'Buy it again / checkout', 'Buy it again and purchase history', 'Book a demo now', 'Book a demography',
  'Book a demo2', 'Instant Book a demo', 'Book a demo / checkout', 'Book a demo and confirm email',
  'Subscribe & Save now', 'Subscribe and saver', 'Subscribe and save2', 'Instant Subscribe and save',
  'Subscribe & Save / checkout', 'Subscribe and save and use this payment method', 'Buy-it-again-now',
  'Book_a_demo_now', 'Subscribe-and-save-now', 'Buy it again / confirm payment', 'Book a demo / send',
  'Subscribe & Save and purchase', 'Send code and send', 'Purchase history and purchase'];

test('tax schedule names are descriptions, while scheduling and adjacent commit actions stay gated', () => {
  const header = 'Business and Rental Income 1099-NEC, 1099-MISC, Schedule C, K-1s';
  const matches = COMMIT_PATTERNS.names.filter(pattern => new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, 'iu').test(header));
  assert.deepEqual(matches, ['schedule'], 'the reported false positive comes from schedule');
  for (const name of [header, 'Schedule A', 'Schedule C', 'Schedule C1', 'Schedule K-1', 'Schedule SE', 'Schedule 1', 'Schedule 1-A', 'Schedule C.', 'Schedule C (business income)']) {
    assert.equal(isCommitName(name), false, name);
    assert.equal(looksLikeCommit(name), false, name);
  }
  for (const name of ['Schedule', 'Schedule pickup', 'Schedule post', 'Schedule call', 'Schedule car', 'Schedule a meeting', 'Schedule a pickup', 'Schedule C1a', 'Schedule 12', 'Schedule 1:1', 'Schedule a 1:1', 'Schedule 1-on-1', 'Schedule 1-1', 'Schedule 1/1', 'Schedule 1.1', 'Schedule a - pickup',
    'Schedule C - Submit return', 'Schedule C and Buy', 'Schedule C and Schedule pickup', 'Buy', 'Place order', 'Submit', 'Send', 'Delete account']) {
    assert.equal(isCommitName(name), true, name);
    assert.equal(looksLikeCommit(name), true, name);
  }
});

test('the three navigation exceptions cover complete labels, preserving consequential variants', () => {
  for (const name of EXACT_EXCEPTIONS) assert.equal(looksLikeCommit(name), false, name);
  for (const name of ADVERSE_EXCEPTIONS) assert.equal(looksLikeCommit(name), true, name);
  for (const name of ['Ｂｕｙ　ｉｔ　ａｇａｉｎ', 'Book\u200ba demo', 'Subscribe\u2060 and save'])
    assert.equal(looksLikeCommit(name), false, name);
  for (const name of ['Ｂｕｙ　ｉｔ　ａｇａｉｎ　ｎｏｗ', 'Book\u200ba demo now', 'Subscrib\u0435 and saver'])
    assert.equal(looksLikeCommit(name), true, name);
});

test('commit names match, and the look-alikes the router lets through stay allowed', () => {
  for (const name of COMMITS) assert.equal(looksLikeCommit(name), true, name);
  for (const name of LOOK_ALIKES) assert.equal(looksLikeCommit(name), false, name);
});

test('names are folded before matching: NFKC, zero-width and bidi marks, Cyrillic and Greek look-alikes, spacing and case', () => {
  assert.equal(normalizeName('\uFF30\uFF4C\uFF41\uFF43\uFF45\u3000\uFF2F\uFF32\uFF24\uFF25\uFF32'), 'place order', 'fullwidth letters and spaces');
  assert.equal(normalizeName('𝐁𝐮𝐲 𝐧𝐨𝐰'), 'buy now', 'styled math letters');
  assert.equal(normalizeName('Pl\u200Bace\u00AD or\u200Dder\uFEFF'), 'place order', 'zero-width and soft hyphen');
  assert.equal(normalizeName('\u202EPay\u202C'), 'pay', 'bidi controls');
  assert.equal(normalizeName('P\u0430y'), 'pay', 'Cyrillic a');
  assert.equal(normalizeName('\u0421\u041E\u041D\u0424\u0406RM'), 'co\u043D\u0444irm'.replace('\u043D', 'h').replace('\u0444', '\u0444'), 'only look-alikes are folded');
  assert.equal(normalizeName('\u0392\u03A5\u03A5'), 'byy', 'Greek capitals');
  assert.equal(normalizeName('  Buy \n\t now  '), 'buy now');
  for (const sly of ['P\u0430y', 'Pl\u200Bace order', '\uFF22\uFF55\uFF59 \uFF4E\uFF4F\uFF57', 'D\u0435lete', '\u0405ubmit', 'S\u0435nd', 'C\u043Enfirm']) {
    assert.equal(isCommitName(sly), false, `the raw router regex misses ${JSON.stringify(sly)}`);
    assert.equal(looksLikeCommit(sly), true, `folded, ${JSON.stringify(sly)} is a commit`);
  }
  assert.equal(looksLikeCommit('Send c\u043Ede'), true, 'a spoofed look-alike exception is judged by its plain reading too, and refused');
  assert.equal(plainName('\u041A\u0443\u043F\u0438\u0442\u044C'), '\u043A\u0443\u043F\u0438\u0442\u044C', 'the plain reading keeps a Cyrillic word whole, for Cyrillic entries in the list');
});

test('combining marks, word joiners, soft hyphens, hyphens inside words and Cherokee or Armenian look-alikes are read through', () => {
  for (const sly of [
    'P\u0332lace order', 'B\u0336u\u0336y\u0336 now', 'Place\u2060order', 'Place\u200Border', 'Pur-chase', 'Pur\u00ADchase', 'Sub\u2011mit', 'De\u2010lete',
    '\u13E2lace order', '\uABB2ay', '\u13DAend', '\u13F4uy now', 'C\u0585nfirm', 'B\u057Dy',
  ]) assert.equal(looksLikeCommit(sly), true, JSON.stringify(sly));
  for (const fine of ['Pur-chase history', 'Confirm e-mail', 'Add-to-cart', 'Send\u2060code', 'Sub-total', 'Pre-order'])
    assert.equal(looksLikeCommit(fine), false, JSON.stringify(fine));
  assert.equal(looksLikeCommit('Pay with Google\u0332 Pay'), true, 'a marked-up exception is judged by its plain reading too, and refused');
  assert.equal(looksLikeCommit('R\u00E9server'), true, 'an accented word in the list still matches in its plain reading');
});

test('a same-origin address that reads like an action is one; another origin or an ordinary place page is not', () => {
  const origin = 'https://shop.example';
  for (const url of ['https://shop.example/checkout/complete', 'shop.example/orders/7/delete', 'https://shop.example/cart?step=confirm', 'https://shop.example/placeOrder'])
    assert.equal(isActionUrl(url, origin), true, url);
  for (const url of ['https://other.example/checkout/complete', 'https://shop.example/maps/place/x', 'https://shop.example/cart'])
    assert.equal(isActionUrl(url, origin), false, url);
});

// Pinned so an edit here is deliberate; the same edit goes to the router's copy.
test('the commit name list is the one the router was given', () => {
  assert.deepEqual(COMMIT_PATTERNS.names, [
    'place order', 'place your order', 'complete order', 'order now', 'purchase', 'buy',
    'pay(?:ment)?', 'confirm', 'book', 'complete booking', 'reserv(?:e|ation)', 'send',
    'post', 'publish', 'reply', 'comment', 'submit', 'easy apply',
    'delete', 'remove', 'close (?:your |my )?account', 'subscribe', 'donate', 'transfer',
    '(?:update|change) (?:your |my )?password', '(?:update|change) (?:your |my )?(?:primary )?e[\\s_-]?mail', 'withdraw', 'cash(?: )?out', 'wire',
    'cancel (?:your |my )?(?:subscription|membership|plan|account|order|booking)', 'unsubscribe', 'deactivate',
    '(?:disable|turn off) (?:your |my )?(?:2fa|mfa|(?:two|2)[\\s_-]?(?:factor|step)|multi[\\s_-]?factor)', 'revoke', 'checkout',
    'start (?:your |my )?(?:\\d+[\\s_-]?(?:day|month)s?[\\s_-]+)?(?:free[\\s_-]+)?trial', 'approve',
    'schedule', 'bid', 'bestellen', 'kauf abschlie(?:ß|ss)en', 'kaufen', 'bezahlen',
    'buchen', 'reservieren', 'bestellung abschicken', 'senden', 'löschen', 'commander',
    'payer', 'valider (?:la|votre) commande', 'confirmer', 'réserver', 'réservation', 'passer la commande',
    'acheter', 'envoyer', 'supprimer', 'comprar', 'pagar', 'reservar',
    'finalizar compra', 'enviar', 'eliminar', 'realizar pedido', 'confirmar',
    'transferir', 'überweisen', 'virement', 'virer', 'passwort (?:ändern|aktualisieren)', '(?:changer|modifier) (?:le |votre )?mot de passe',
    'cambiar (?:la |tu )?contraseña', '(?:abo|abonnement|vertrag) kündigen', 'résilier', 'désabonner', 'cancelar (?:suscripción|suscripcion|cuenta|pedido)',
    '(?:fermer|désactiver) (?:le |mon |votre )?compte', 'konto (?:schließen|deaktivieren)', 'cerrar (?:la |tu )?cuenta', 'auszahlen', 'retirer (?:les |mes )?fonds',
    'retirar fondos', 'widerrufen', 'révoquer', 'revocar', 'genehmigen', 'approuver', 'aprobar',
  ]);
  assert.equal(COMMIT_PATTERNS.notCommit.length, 14);
  assert.deepEqual(COMMIT_PATTERNS.notCommit.slice(-3), [
    '^\\s*buy it again\\s*$', '^\\s*book a demo\\s*$', '^\\s*subscribe (?:&|and) save\\s*$',
  ]);
});

// The router (alans-way-agents PR #89) reads its own commit-patterns.json.
// Select the integration target explicitly; unrelated home/sibling checkouts
// must not change the result of the local suite.
const routerDir = process.env.ALANS_WAY_AGENTS
  ? path.resolve(process.env.ALANS_WAY_AGENTS, 'alans-way/scripts') : null;
test('the router copy is the same list and judges every name the same way', {
  skip: !routerDir && 'no alans-way-agents checkout with commit-patterns.json (set ALANS_WAY_AGENTS)',
}, () => {
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(routerDir, 'commit-patterns.json'), 'utf8')), COMMIT_PATTERNS, `${routerDir}/commit-patterns.json and src/commit-patterns.json differ`);
  const router = require(path.join(routerDir, 'workspace-router.cjs'));
  assert.deepEqual([...COMMITS, ...LOOK_ALIKES, ...EXACT_EXCEPTIONS, ...ADVERSE_EXCEPTIONS]
    .filter((name) => router.isCommitName(name) !== isCommitName(name)), [], 'the router and the app disagree on these names');
  if (router.isActionUrl) for (const url of ['https://s.example/order/complete', 'https://s.example/buy', ' https://s.example/x?step=confirm ', 'https://s.example/maps/place/x'])
    assert.equal(router.isActionUrl(url, 'https://s.example'), isActionUrl(url, 'https://s.example'), url);
});

test('the app and running-router fixture contract agrees on names and action links', {
  skip: !routerDir && 'no alans-way-agents checkout (set ALANS_WAY_AGENTS)',
}, (t) => {
  const fixturePath = path.resolve(routerDir, '../../tests/commit_pattern_fixtures.json');
  // A pre-fixture plugin still supports the public router exports and the
  // parity test above; absence of test data is not a runtime capability.
  if (!fs.existsSync(fixturePath)) return t.skip('plugin checkout predates shared adverse fixtures');
  const fixtures = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const router = require(path.join(routerDir, 'workspace-router.cjs'));
  for (const fixture of fixtures.names) {
    assert.equal(router.isCommitName(fixture.name), fixture.commit, `router: ${fixture.name}`);
    assert.equal(isCommitName(fixture.name), fixture.commit, `app: ${fixture.name}`);
    assert.equal(looksLikeCommit(fixture.name), fixture.commit, `folded app: ${fixture.name}`);
  }
  for (const fixture of fixtures.links) {
    const actionUrl = isActionUrl(fixture.href, 'https://shop.example');
    assert.equal(looksLikeCommit(fixture.name) || actionUrl, fixture.commit, fixture.href);
    // The router checks link addresses privately; test_commit_gate.py sends
    // these exact fixtures over MCP and verifies no blocked click forwards.
  }
});

const READ_ONLY_SCRIPTS = ['document.title', 'document.body.innerText', 'document.body.innerText.slice(0, 200)', 'document.querySelectorAll("a").length', 'location.href',
  'document.querySelector("h1").getBoundingClientRect().top', 'JSON.stringify(document.querySelector("h1").getBoundingClientRect())',
  '[...document.querySelectorAll("li")].map(li => li.textContent.trim()).join("|")', 'Array.from(document.querySelectorAll("a"), a => a.href).filter(h => h.includes("/doc"))',
  '(() => { const rows = document.querySelectorAll("tr"); return { count: rows.length, first: rows[0].innerText, url: location.href }; })()',
  '(function () { let n = 0; for (const a of document.links) { n = n + 1; } return n; })()', 'document.querySelector("a").getAttribute("onclick")',
  'document.querySelector(\'a[href^="javascript:"]\') ? 1 : 0', 'document.readyState === "complete" && location.pathname.startsWith("/a")', 'document.querySelector("button").classList.contains("on")', 'document.querySelector("input").value', 'document.querySelector("input").checked', 'document.querySelector("x-switch").shadowRoot.querySelector("input").checked', 'scrollY'];
const GATED_SCRIPTS = [
  'document.querySelector("button").click()', 'const f = document.querySelector("button").click', 'document.querySelector("#go")["cl"+"ick"]()', 'document.querySelector("#go")[\'cl\'+\'ick\']()',
  'window["fe"+"tch"]("/orders", { method: "POST" })', 'window[`fe${"tch"}`]("/x")', 'globalThis.fetch("/x")', 'self.fetch("/x")', 'fetch("/x")', 'new XMLHttpRequest()', 'navigator.sendBeacon("/x")',
  'document.forms[0].submit()', 'document.forms[0].requestSubmit()', 'document["forms"][0]["submit"]()', 'document.forms[0].elements.q.value = "x"', 'document.querySelector("input").value = "x"',
  'document.querySelector("input").setAttribute("value", "x")', 'document.cookie', 'document.cookie = "a=b"', 'localStorage.getItem("k")', 'sessionStorage.clear()', 'indexedDB.open("x")',
  'location = "/other"', 'location.href = "/other"', 'location.assign("/other")', 'location.replace("/other")', 'location.reload()', 'history.back()', 'window.open("/x")',
  'eval("1")', '(0, eval)("1")', 'new Function("return 1")()', 'Function("return 1")()', 'setTimeout(() => 1, 5)', 'setTimeout("go()", 5)', 'setInterval("go()", 5)', 'import("/x.js")', 'document.write("x")',
  'document.title = "x"', 'document.title++', 'document.body.innerText()', 'document.querySelector("input").value()', 'const f = document.body.innerText; f()', 'count += 1', 'x = 1', 'document.body.innerHTML = ""', 'document.querySelector("a").remove()', 'document.body.appendChild(document.createElement("a"))',
  'document.querySelector("a").dispatchEvent(new Event("click"))', 'document.querySelector("a").onclick = go', 'document.body.addEventListener("click", go)',
  'document.querySelector("a").constructor.constructor("return 1")()', 'document.title.constructor', 'Object.assign(document.body, {})', 'document[k]', 'document.title["length"]',
  'document.querySelector("a")?.click?.()', 'this.fetch("/x")', 'var x = document.title', 'function f() { return 1 } f()', 'const { cookie } = document', '(({submit: s}, f) => [0].forEach(s, f))(document.forms[0], document.forms[0])', '(({cookie}) => cookie)(document)',
  '(function({click: c}, e) { return [0].map(c, e) })(document.body, document.body)', '(([a]) => a)(document.links)', '((a = document.cookie) => a)()', 'const f = async () => 1',
  'document.title\u0020; fetch("/x")', 'document.title /* c */', 'document.title.replace(/a/g, "b")', 'tag`${document.title}`', '`${document.cookie}`', 'document.title; \u0066etch("/x")',
  '(fetch => fetch)(1); fetch("/x")', '(eval => eval)(1); eval("1")', '(() => { let fetch; })(); fetch("/x")', 'fetch => fetch\nfetch("/x")',
  '[0].map(fetch => fetch, fetch("/x"))', 'for (let fetch of document.links) {} fetch("/x")', 'get', 'while (true) {}', 'document.designMode = "on"', 'document.querySelector("a").scrollIntoView()', 'document.querySelector("input").focus()', '', '(', 'document.title)'];

test('a script that can only read the page is read-only; anything that could write, navigate, send or run dynamic code is not', () => {
  for (const code of READ_ONLY_SCRIPTS) assert.equal(isReadOnlyScript(code), true, code);
  for (const code of GATED_SCRIPTS) assert.equal(isReadOnlyScript(code), false, code);
});

test('Runtime.evaluate and callFunctionOn inherit the script test; other acting DevTools methods do not', () => {
  for (const [method, params] of [
    ['Runtime.evaluate', { expression: 'document.title' }],
    ['Runtime.evaluate', { expression: '(() => document.body.innerText)()' }],
    ['Runtime.callFunctionOn', { functionDeclaration: 'function () { return document.title; }' }],
    ['Runtime.callFunctionOn', { functionDeclaration: '() => location.href' }],
  ]) assert.equal(isReadOnlyCdp(method, params), true, method);
  for (const [method, params] of [
    ['Runtime.evaluate', { expression: 'document.querySelector("button").click()' }],
    ['Runtime.evaluate', { expression: 'setTimeout("go()", 5)' }],
    ['Runtime.evaluate', { expression: '(' }],
    ['Runtime.evaluate', {}],
    ['Runtime.callFunctionOn', { functionDeclaration: 'function () { this.click(); }' }],
    ['Runtime.callFunctionOn', { functionDeclaration: 'function () { return this.textContent; }' }],
    ['Runtime.callFunctionOn', { functionDeclaration: 'function (f, o) { return [0].map(f, o); }', arguments: [{ objectId: 'click-fn' }, { objectId: 'button' }] }],
    ['Input.dispatchMouseEvent', { type: 'mousePressed' }],
    ['Input.dispatchKeyEvent', { type: 'keyDown' }],
    ['Page.navigate', { url: 'https://example.com/' }],
    ['Page.reload', {}],
    ['Emulation.setDeviceMetricsOverride', {}],
    ['Page.enable', {}],
    ['DOM.setAttributeValue', {}],
  ]) assert.equal(isReadOnlyCdp(method, params), false, method);
  for (const method of ['DOM.getDocument', 'DOM.querySelectorAll', 'DOMSnapshot.captureSnapshot', 'Accessibility.getFullAXTree', 'Page.captureScreenshot', 'Page.getFrameTree', 'Runtime.getProperties', 'CSS.getComputedStyleForNode'])
    assert.equal(isReadOnlyCdp(method, {}), true, method);
});

test('both eval implementations tolerate only a failed probe for provably read-only scripts', () => {
  const fs = require('node:fs');
  for (const file of ['../src/main.cjs', '../scripts/vps-browser-host.cjs']) {
    const source = fs.readFileSync(require.resolve(file), 'utf8');
    assert.match(source, /if \(isReadOnlyScript\(code\)\) \{\s*try \{ await refuseChallenge\(wc\); \} catch \(error\) \{ if \(error\?\.code === 'challenge_present'\) throw error; \}/, `${file}: a read-only eval outlives a slow probe but is still refused on a known challenge`);
  }
});
