'use strict';

// 一个本地 HTTP Agent。把 act 换成自己的策略即可。此示例只处理遥测模式。
const http = require('node:http');
const act = require('./pilot.cjs');

function createServer() {
  return http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/act') {
      res.writeHead(404).end();
      return;
    }
    try {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 512 * 1024) throw Error('请求过大');
      }
      const {state, runId, course, stepSeconds} = JSON.parse(raw);
      if (!state?.position || !state.nextGate) throw Error('需要遥测输入');
      const action = await act(state, {runId, course, stepSeconds});
      res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(action));
    } catch {
      res.writeHead(400).end();
    }
  });
}
module.exports = {createServer};
if (require.main === module) {
  const server = createServer();
  server.listen(Number(process.argv[2] || 9000), '127.0.0.1', () => {
    console.log('本地示例已就绪 http://127.0.0.1:' + server.address().port + '/act');
  });
}
