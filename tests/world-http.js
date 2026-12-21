'use strict';

async function startNativeServer(createServer, dir) {
 const server = createServer({
  physicsBackend:'rust', taskBackend:'rust', communicationBackend:'rust',
  navigationBackend:'rust', journalDir:dir, replayJournal:true,
 });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 return {server, base:'http://127.0.0.1:' + server.address().port};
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
