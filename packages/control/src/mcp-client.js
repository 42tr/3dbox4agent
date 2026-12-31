'use strict';

function delay(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>{clearTimeout(timer);reject(signal.reason)};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve()},ms);
    signal?.addEventListener('abort',abort,{once:true});
  });
}

// Use the same wire protocol and retry identifiers in Node and the Console.
// Never send operator cookies with the integration's bearer token.
function mcpClient(url, token, signal, randomUUID = () => String(globalThis.crypto.randomUUID())) {
  const version = '2026-07-28';
  return async (tool, args) => {
    const name = 'box_' + tool, id = randomUUID();
    const body = JSON.stringify({jsonrpc:'2.0', id, method:'tools/call', params:{name, arguments:args,
      _meta:{'io.modelcontextprotocol/protocolVersion':version,
        'io.modelcontextprotocol/clientInfo':{name:'transport-experiment',version:'1'},
        'io.modelcontextprotocol/clientCapabilities':{}}}});
    for (let attempt = 1; ; attempt++) {
      // Reuse the application request ID after an ambiguous response.
      signal?.throwIfAborted();
      let response, raw;
      try {
        response = await fetch(url, {method:'POST', credentials:'omit', redirect:'error', body, signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(35000)]) : AbortSignal.timeout(35000),
          headers:{authorization:'Bearer '+token, 'content-type':'application/json', accept:'application/json, text/event-stream',
            'mcp-protocol-version':version, 'mcp-method':'tools/call', 'mcp-name':name}});
        raw = await response.text();
      } catch (error) {
        if (attempt >= 3 || signal?.aborted) throw error;
        await delay(300 * attempt, signal);
        continue;
      }
      // The edge can reject an MCP call before the server accepts it.
      // Retain both the JSON-RPC ID and the original tool arguments.
      const seconds=response.headers.get('retry-after');
      if (attempt < 3 && [429,503].includes(response.status) && /^[0-9]{1,3}$/.test(seconds)) {
        await delay(Math.max(300 * attempt, 1000 * Math.min(5, Number(seconds))), signal);
        continue;
      }
      if (!response.ok) throw Object.assign(Error(name+' HTTP '+response.status), {status:response.status});
      const message = response.headers.get('content-type')?.includes('text/event-stream')
        ? raw.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>JSON.parse(line.slice(5))).find(m=>m.id===id)
        : JSON.parse(raw);
      if (!message?.result) throw Error(name+' received an invalid MCP response');
      const result = message.result.structuredContent;
      if (!message.result.isError) return result;
      const limited = result?.code === 'rate_limited' && result.retryable === true;
      if (attempt >= 3 || (!limited && result?.code !== 'outcome_unknown')) {
        throw Object.assign(Error(name+': '+result?.code), {code:result?.code});
      }
      const wait = limited && Number.isSafeInteger(result.retry_after_ms) ? Math.min(5000, result.retry_after_ms) : 0;
      await delay(Math.max(300 * attempt, wait), signal);
    }
  };
}

module.exports = {mcpClient};
