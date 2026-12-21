'use strict';
// In-process reference used only by tests and the legacy benchmark.
const fs = require('node:fs');
const {pipeline} = require('node:stream/promises');

// Each admitted GET buffers at most a stream high-water mark, rather than a GLB.
function createBlobResponder({maxConcurrent = 8} = {}) {
 if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError('maxAssetDownloads must be a positive integer');
 let active = 0;
 return {
  get activeDownloads() { return active; },
  async serve(req, res, file, hash) {
   const head = req.method === 'HEAD';
   if (!head && active >= maxConcurrent) {
    res.writeHead(503, {'retry-after':'1', 'cache-control':'no-store', 'content-type':'application/json'});
    res.end(JSON.stringify({error:'asset_download_busy'}));
    return;
   }
   if (!head) active++;
   let stream;
   try {
    const stat = await fs.promises.stat(file);
    if (res.destroyed || req.aborted) return;
    const headers = {'content-type':'model/gltf-binary', 'content-length':stat.size,
     'cache-control':'private, max-age=31536000, immutable', 'etag':'"'+hash+'"', 'x-content-type-options':'nosniff'};
    if (head) { res.writeHead(200, headers); res.end(); return; }
    stream = fs.createReadStream(file, {highWaterMark:64 * 1024});
    res.writeHead(200, headers);
    // pipeline handles backpressure and destroys the file stream on disconnect.
    await pipeline(stream, res);
   } finally {
    if (stream) stream.destroy();
    if (!head) active--;
   }
  }
 };
}
module.exports = {createBlobResponder};
