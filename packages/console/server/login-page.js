'use strict';

const {createHash} = require('node:crypto');
const {readFileSync} = require('node:fs');
const html = readFileSync(require.resolve('../static/login.html'));
const source = html.toString('utf8');
function hash(tag) {
  const [, content] = source.match(new RegExp(`<${tag}>(.*?)</${tag}>`, 's'));
  return createHash('sha256').update(content).digest('base64');
}
const csp = `default-src 'none'; script-src 'sha256-${hash('script')}'; style-src 'sha256-${hash('style')}'; connect-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;

function serveLogin(req, res) {
  res.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'content-length': html.length,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': csp});
  res.end(req.method === 'HEAD' ? undefined : html);
}
module.exports = {serveLogin};
