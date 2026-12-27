'use strict';
const assert = require('node:assert/strict');

async function startNativeServer(createServer, dir, {communicationBackend='rust', ...options}={}) {
 const server = createServer({
  physicsBackend:'rust', taskBackend:'rust', communicationBackend,
  navigationBackend:'rust', journalDir:dir, replayJournal:true,
 });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const base = 'http://127.0.0.1:' + server.address().port;
 const raw = request(base, {alwaysJson:options.alwaysJson});
 const req = options.checkStatus ? request(base, options) : raw;
 const root = s => '/sessions/' + s.sessionId;
 async function expect(status, ...args) {
  const [code, value] = await raw(...args);
  if (code !== status) assert.equal(code, status, JSON.stringify(value));
  return value;
 }
 return {
  server, base, req, root,
  state: s => expect(200, root(s), 'GET', undefined, s.adminToken),
  mutation: (s, route, data = {}) => expect(200, root(s) + route, 'POST', data, s.adminToken),
  fork: (s, revision) => expect(201, '/event-journals/' + s.sessionId + '/fork', 'POST', {revision}, s.adminToken),
  async credential(s, id='alpha') {
   const result = await expect(201, root(s) + '/coordinators/' + id + '/credentials', 'POST', {}, s.adminToken);
   return result.coordinatorToken;
  },
 };
}

function request(base, {checkStatus=false, alwaysJson=false}={}) {
 return async function req(route, method='GET', data, token) {
  const headers = {};
  if (alwaysJson) headers['content-type'] = 'application/json';
  if (token) headers.authorization = 'Bearer ' + token;
  const options = {method, headers};
  if (data !== undefined) {
   headers['content-type'] = 'application/json';
   options.body = JSON.stringify(data);
  }
  const response = await fetch(base + route, options);
  const value = await response.json();
  if (!checkStatus) return [response.status, value];
  if (!response.ok) throw Object.assign(Error(value.error), {status:response.status});
  return value;
 };
}

module.exports = {startNativeServer, request};
