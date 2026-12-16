#!/usr/bin/env node
'use strict';

// Multi-provider AList bridge for the Plinth File Provider extension.
//
// One loopback process serves every configured provider:
//
//   /dav/quark/...   -> AList /dav/quark/...
//   /dav/baidu/...   -> AList /dav/baidu/...
//
// Physical storage identity is shared across routes. Legacy opaque IDs are
// compatibility projections onto that authority, not separate path maps.
//
// Provider authentication and storage configuration belong entirely to AList.
// The loopback control API is read-only: Plinth only discovers whether a
// configured AList mount is present and healthy.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const { once } = require('events');
const { Readable } = require('stream');
const { pipeline } = require('node:stream/promises');
const { bridgePort, providers, requireProvider } = require('./providers');
const { versionFor, checkPrecondition, atomicJSON, MutationLocks, snapshot } = require('./sync-policy');
const mutationLocks = new MutationLocks();

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = parseInt(argOf('--port', String(bridgePort)), 10);
const HOST = argOf('--host', process.env.FP_BRIDGE_HOST || '127.0.0.1');
const REMOTE_AUTH_FILE = argOf('--remote-auth-file', process.env.FP_REMOTE_AUTH_FILE || '');
const REMOTE_ALLOW_IP = argOf('--allow-ip', process.env.FP_REMOTE_ALLOW_IP || '');
const ONLY_PROVIDER = argOf('--provider', process.env.FP_BRIDGE_PROVIDER || '');
const ALIST = argOf('--alist', 'http://127.0.0.1:5244');
const LEGACY_ROOT = argOf('--root', '/quark');
const preferredDataDir = path.join(os.homedir(), '.cloud-drive-fp-data');
const legacyDataDir = path.join(__dirname, '..', '..', '..', 'quark-sync');
const DATA_DIR = process.env.FP_DATA_DIR
  || (fs.existsSync(path.join(preferredDataDir, 'alist-admin-pass.txt'))
    || !fs.existsSync(path.join(legacyDataDir, 'alist-admin-pass.txt'))
    ? preferredDataDir
    : legacyDataDir);
const DAV_PREFIX = '/dav';
const CONTROL_PREFIX = '/control/providers';

fs.mkdirSync(DATA_DIR, { recursive: true });

const defaultProvider = [...providers.values()].find((p) => p.mountPath === LEGACY_ROOT)
  || providers.get('quark')
  || { id: 'legacy', displayName: 'Legacy', mountPath: LEGACY_ROOT };

function adminPassword() {
  try {
    return fs.readFileSync(path.join(DATA_DIR, 'alist-admin-pass.txt'), 'utf8').trim();
  } catch {
    return '';
  }
}

function alistWebDAVAuthorization() {
  const password = adminPassword();
  return password ? 'Basic ' + Buffer.from(`admin:${password}`).toString('base64') : '';
}

// --- Per-provider identity state --------------------------------------------

const {IdentityRegistry}=require('./identity-registry');
const identities=new IdentityRegistry(DATA_DIR);

// --- AList WebDAV ------------------------------------------------------------

const relToURL = (provider, rel) => ALIST + '/dav' + provider.mountPath
  + (rel ? '/' + rel.split('/').map(encodeURIComponent).join('/') : '');

function forward(provider, req, res, method, relPath, extraHeaders = {}) {
  const authorization = alistWebDAVAuthorization();
  if (!authorization) return send(res, 503, 'AList admin credential is not configured');
  const u = new URL(relToURL(provider, relPath));
  const headers = { Authorization: authorization, ...extraHeaders };
  if (method === 'PUT' && req) {
    for (const key of ['content-length','content-type']) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }
  }
  const upstream = http.request(u, { method, headers }, (downstream) => {
    const responseHeaders = {
      'Content-Type': downstream.headers['content-type'] || 'application/octet-stream',
      'Accept-Ranges': downstream.headers['accept-ranges'] || 'bytes',
    };
    if (downstream.headers['content-length']) {
      responseHeaders['Content-Length'] = downstream.headers['content-length'];
    }
    if (downstream.headers['content-range']) {
      responseHeaders['Content-Range'] = downstream.headers['content-range'];
    }
    res.writeHead(downstream.statusCode || 200, responseHeaders);
    downstream.pipe(res);
  });
  upstream.on('error', () => { try { send(res, 502, 'Backend error'); } catch {} });
  if (req) req.pipe(upstream);
  else upstream.end();
}

function propfindAndRewrite(provider, state, relPath, depth, callback) {
  const authorization = alistWebDAVAuthorization();
  if (!authorization) return callback(null, 503, 'AList admin credential is not configured');
  const u = new URL(relToURL(provider, relPath));
  const upstream = http.request(u, {
    method: 'PROPFIND',
    headers: { Authorization: authorization, Depth: depth || '1' },
  }, (downstream) => {
    const chunks = [];
    downstream.on('data', (chunk) => chunks.push(chunk));
    downstream.on('end', () => {
      const xml = Buffer.concat(chunks).toString('utf8');
      if (downstream.statusCode !== 207) {
        return callback(null, downstream.statusCode || 500, xml);
      }
      let rewritten;
      try{rewritten=rewritePropfind(provider,state,xml,relPath,depth);}
      catch(error){return callback(null,503,'Identity persistence failed');}
      callback(rewritten,207,null);
    });
  });
  upstream.on('error', () => callback(null, 502, null));
  upstream.end();
}

const xmlEscape = (value) => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function rewritePropfind(provider, state, xml, dirRel, depth) {
  const responses = xml.match(/<D:response>[\s\S]*?<\/D:response>/g) || [];
  const parts = [];
  const prefix = '/dav' + provider.mountPath;

  for (const response of responses) {
    const href = (response.match(/<D:href>([^<]*)<\/D:href>/) || [])[1] || '';
    let rel = '';
    try {
      const full = decodeURIComponent(href).replace(/\/$/, '');
      rel = full.startsWith(prefix)
        ? full.slice(prefix.length + (full[prefix.length] === '/' ? 1 : 0))
        : '';
    } catch {
      continue;
    }

    const id = rel === '' ? '' : state.idForPath(rel);
    let parentID;
    const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    // A Depth:1 PROPFIND includes the requested directory itself followed by
    // its children. The requested directory must report its real parent; using
    // dirRel for that first response makes the directory its own parent and
    // causes File Provider write coordination to fail with EDEADLK.
    if (depth === '0' || rel === dirRel) {
      parentID = parentRel === '' ? '' : state.idForPath(parentRel);
    } else {
      parentID = dirRel === '' ? '' : state.idForPath(dirRel);
    }

    const isDirectory = /<D:collection[^>]*\/>/.test(response) || href.endsWith('/');
    const size = (response.match(/<D:getcontentlength>(\d+)<\/D:getcontentlength>/) || [])[1] || '';
    const modified = (response.match(/<D:getlastmodified>([^<]*)<\/D:getlastmodified>/) || [])[1] || '';
    const etag = versionFor((response.match(/<D:getetag>([^<]*)<\/D:getetag>/) || [])[1] || '', modified, size);

    // Dynamic storage routes expose their own stable namespace, including to
    // ordinary path-oriented WebDAV consumers that resolve returned hrefs.
    const publicHref = /^s[0-9]+$/.test(provider.id)
      ? '/dav/' + provider.id + (rel ? '/' + rel.split('/').map(encodeURIComponent).join('/') : '') + (isDirectory ? '/' : '')
      : href;
    parts.push([
      '  <D:response>',
      `    <D:href>${xmlEscape(publicHref)}</D:href>`,
      '    <D:propstat>',
      '      <D:prop>',
      `        <D:resourcetype>${isDirectory ? '<D:collection/>' : ''}</D:resourcetype>`,
      isDirectory ? '' : `        <D:getcontentlength>${size}</D:getcontentlength>`,
      `        <D:getlastmodified>${modified}</D:getlastmodified>`,
      `        <D:getetag>${etag}</D:getetag>`,
      `        <D:fileid>${xmlEscape(id)}</D:fileid>`,
      `        <D:parentid>${xmlEscape(parentID)}</D:parentid>`,
      '      </D:prop>',
      '      <D:status>HTTP/1.1 200 OK</D:status>',
      '    </D:propstat>',
      '  </D:response>',
    ].join('\n'));
  }

  state.save();
  return '<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n'
    + parts.join('\n') + '\n</D:multistatus>\n';
}

// --- Bridge routing ----------------------------------------------------------

// Resolve AList storage identities in the shared bridge, rather than in a platform adapter.
let discoveredAt = 0;
let discoveredStatuses = [];
async function discoverStorages(force = false) {
  if (!force && Date.now() - discoveredAt < 15000) return discoveredStatuses;
  const storages = await storageList(await alistAdminToken());
  for (const storage of storages) {
    const id = `s${Number(storage.id)}`;
    if (!/^s[1-9][0-9]*$/.test(id) || !storage.mount_path) continue;
    const profile = [...providers.values()].find(p => !/^s[0-9]+$/.test(p.id) && p.driver === storage.driver);
    providers.set(id, { ...profile, id, driver: storage.driver, mountPath: storage.mount_path,
      displayName: String(storage.remark || '').trim() || storage.mount_path.split('/').filter(Boolean).pop() || id });
  }
  const active = new Set(storages.map(storage => `s${Number(storage.id)}`));
  for (const id of providers.keys()) if (/^s[0-9]+$/.test(id) && !active.has(id)) providers.delete(id);
  discoveredStatuses = storages.filter(storage => providers.has(`s${Number(storage.id)}`))
    .map(storage => publicStorageStatus(providers.get(`s${Number(storage.id)}`), storage));
  discoveredAt = Date.now();
  return discoveredStatuses;
}

function davRoute(pathname) {
  if (pathname !== DAV_PREFIX && !pathname.startsWith(DAV_PREFIX + '/')) return null;
  const rest = pathname.slice(DAV_PREFIX.length);
  const segments = rest.split('/').filter(Boolean);
  if(segments.length&&/^s[0-9]+$/.test(segments[0])&&!providers.has(segments[0]))return null;

  let provider = defaultProvider;
  if (segments.length && providers.has(decodeURIComponent(segments[0]))) {
    provider = providers.get(decodeURIComponent(segments.shift()));
  }

  const storage=/^s[0-9]+$/.test(provider.id)
    ? providers.get(provider.id)
    : [...providers.values()].find(p=>/^s[0-9]+$/.test(p.id)&&p.mountPath===provider.mountPath);
  if(!storage)return null;
  return {
    provider:{...storage,id:provider.id},
    state:identities.view(storage.id,provider.id),
    providerPath:'/'+segments.join('/')
  };
}

function resolve(state, providerPath) {
  let rel;
  try {
    rel = decodeURIComponent(providerPath);
  } catch {
    return null;
  }
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0) return { target: '', parentDir: null, name: null };

  if (parts[0] === '.id') {
    const id = parts[1];
    const baseRel = state.resolveID(id);
    if (baseRel === undefined) return null;
    if (parts.length === 2) return { target: baseRel, parentDir: null, name: null };
    const name = parts.slice(2).join('/');
    if (!safeName(name)) return null;
    return {
      target: baseRel ? baseRel + '/' + name : name,
      parentDir: baseRel,
      name,
    };
  }

  const name = parts.join('/');
  if (!safeName(name)) return null;
  return { target: name, parentDir: '', name };
}

const safeName = (name) => !name.split('/').some((part) => part === '.' || part === '..');

// --- AList provider-management API ------------------------------------------

let cachedAdminToken = '';
let cachedAdminTokenExpiresAt = 0;

async function alistAdminToken() {
  if (cachedAdminToken && Date.now() < cachedAdminTokenExpiresAt) return cachedAdminToken;

  const password = adminPassword();
  if (!password) throw new Error('AList admin credential is not configured');
  const response = await fetch(ALIST + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  const payload = await response.json();
  if (payload.code !== 200 || !payload.data?.token) {
    throw new Error(payload.message || 'AList admin login failed');
  }
  cachedAdminToken = payload.data.token;
  cachedAdminTokenExpiresAt = Date.now() + 5 * 60 * 1000;
  return cachedAdminToken;
}

const alistPath = (provider, relPath) =>
  provider.mountPath + (relPath ? '/' + relPath.replace(/^\/+|\/+$/g, '') : '');

async function alistJSON(endpoint, body) {
  const token = await alistAdminToken();
  const response = await fetch(ALIST + endpoint, {
    method: 'POST',
    headers: {
      Authorization: token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  let payload = null;
  try { payload = await response.json(); } catch {}
  if (!response.ok || payload?.code !== 200) {
    throw new Error(payload?.message || `AList ${endpoint} returned HTTP ${response.status}`);
  }
  return payload?.data;
}

async function alistUpload(provider, req, relPath) {
  const token = await alistAdminToken();
  const fullPath = alistPath(provider, relPath);
  const headers = {
    Authorization: token,
    'File-Path': encodeURIComponent(fullPath),
    'As-Task': 'false',
    'Content-Type': req.headers['content-type'] || 'application/octet-stream',
  };
  const length = req.headers['content-length'];
  if (length) headers['Content-Length'] = String(length);
  const response = await fetch(ALIST + '/api/fs/put', {
    method: 'PUT',
    headers,
    body: req,
    duplex: 'half',
  });
  let payload = null;
  try { payload = await response.json(); } catch {}
  if (!response.ok || payload?.code !== 200) {
    throw new Error(payload?.message || `AList upload returned HTTP ${response.status}`);
  }
}

async function alistMkdir(provider, relPath) {
  await alistJSON('/api/fs/mkdir', { path: alistPath(provider, relPath) });
}

function splitRelPath(relPath) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  const name = parts.pop() || '';
  return { dir: parts.join('/'), name };
}

async function alistRemove(provider, relPath) {
  const { dir, name } = splitRelPath(relPath);
  if (!name) throw new Error('Refusing to remove provider root');
  await alistJSON('/api/fs/remove', {
    dir: alistPath(provider, dir),
    names: [name],
  });
}

async function alistRename(provider, relPath, newName) {
  await alistJSON('/api/fs/rename', {
    path: alistPath(provider, relPath),
    name: newName,
  });
}

async function alistMove(provider, sourceRel, destinationRel, overwrite) {
  if (sourceRel === destinationRel) return;
  const source = splitRelPath(sourceRel);
  const destination = splitRelPath(destinationRel);
  if (!source.name || !destination.name) throw new Error('Invalid AList move path');

  if (overwrite) {
    try { await alistRemove(provider, destinationRel); } catch {}
  }

  let movingName = source.name;
  if (source.dir !== destination.dir && source.name !== destination.name) {
    const temporaryName = `.plinth-move-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    await alistRename(provider, sourceRel, temporaryName);
    movingName = temporaryName;
    await alistJSON('/api/fs/move', {
      src_dir: alistPath(provider, source.dir),
      dst_dir: alistPath(provider, destination.dir),
      names: [movingName],
    });
    await alistRename(
      provider,
      destination.dir ? destination.dir + '/' + movingName : movingName,
      destination.name,
    );
    return;
  }

  if (source.dir !== destination.dir) {
    await alistJSON('/api/fs/move', {
      src_dir: alistPath(provider, source.dir),
      dst_dir: alistPath(provider, destination.dir),
      names: [movingName],
    });
  }
  if (movingName !== destination.name) {
    const currentRel = destination.dir ? destination.dir + '/' + movingName : movingName;
    await alistRename(provider, currentRel, destination.name);
  }
}

const {QuarkPaging}=require('./quark-paging');
const quarkPaging=new QuarkPaging({cacheFile:path.join(DATA_DIR,'quark-native-lookup-v1.json'),configuration:async id=>{
  const rows=await storageList(await alistAdminToken());
  return rows.find(s=>'s'+Number(s.id)===id);
}});
async function alistFileLink(provider, relPath) {
  const token = await alistAdminToken();
  const fullPath = provider.mountPath + (relPath ? '/' + relPath : '');
  const response = await fetch(ALIST + '/api/fs/get', {
    method: 'POST',
    headers: {
      Authorization: token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path: fullPath, password: '', refresh: false }),
  });
  const payload = await response.json();
  if (payload.code !== 200 || !payload.data?.raw_url) {
    throw new Error(payload.message || 'AList did not return a direct download link');
  }
  return {
    url: payload.data.raw_url,
    size: Number(payload.data.size || 0),
    headers: payload.data.header || {},
  };
}

function directDownloadHeaders(provider, link, range) {
  const headers = { ...link.headers, 'Accept-Encoding': 'identity' };
  if (provider.downloadUserAgent) headers['User-Agent'] = provider.downloadUserAgent;
  if (range) headers.Range = range;
  return headers;
}

async function directProxyDownload(provider, res, relPath, range, knownLink=null) {
  const link = knownLink || await alistFileLink(provider, relPath);
  const response = await fetch(link.url, {
    headers: directDownloadHeaders(provider, link, range),
    redirect: 'follow',
  });
  if (!response.ok && response.status !== 206) {
    await response.body?.cancel();
    throw new Error(`Direct download returned HTTP ${response.status}`);
  }

  const headers = {
    'Content-Type': response.headers.get('content-type') || 'application/octet-stream',
    'Accept-Ranges': response.headers.get('accept-ranges') || 'bytes',
  };
  for (const name of ['content-length', 'content-range']) {
    const value = response.headers.get(name);
    if (value) headers[name.replace(/^./, (c) => c.toUpperCase()).replace(/-./g, (m) => m.toUpperCase())] = value;
  }
  res.writeHead(response.status, headers);
  if (!response.body) return res.end();
  // Await the body transfer so upstream socket errors reach the request handler,
  // rather than becoming unhandled stream errors that terminate the bridge.
  await pipeline(Readable.fromWeb(response.body), res);
}

async function fetchDirectChunk(provider, link, start, end, signal) {
  const response = await fetch(link.url, {
    headers: directDownloadHeaders(provider, link, `bytes=${start}-${end}`),
    redirect: 'follow',
    signal,
  });
  if (response.status !== 206) {
    await response.body?.cancel();
    throw new Error(`Direct range request returned HTTP ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const expected = end - start + 1;
  if (buffer.length !== expected) {
    throw new Error(`Direct range length mismatch: got ${buffer.length}, expected ${expected}`);
  }
  return buffer;
}

async function parallelDirectDownload(provider, res, relPath) {
  const link = await alistFileLink(provider, relPath);
  if (!Number.isFinite(link.size) || link.size <= 0) {
    return directProxyDownload(provider, res, relPath, null);
  }

  const chunkSize = Math.max(1024 * 1024, Number(provider.downloadChunkSize || 16 * 1024 * 1024));
  const concurrency = Math.max(1, Math.min(16, Number(provider.downloadConcurrency || 4)));
  const chunkCount = Math.ceil(link.size / chunkSize);

  // Small files do not benefit from paying the setup cost for several ranges.
  if (chunkCount <= 1 || concurrency === 1) {
    return directProxyDownload(provider, res, relPath, null);
  }

  const controller = new AbortController();
  res.once('close', () => controller.abort());
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(link.size),
    'Accept-Ranges': 'bytes',
  });

  const inFlight = new Map();
  let nextToLaunch = 0;
  const launch = (index) => {
    const start = index * chunkSize;
    const end = Math.min(link.size - 1, start + chunkSize - 1);
    inFlight.set(
      index,
      fetchDirectChunk(provider, link, start, end, controller.signal)
        .then((buffer) => ({ buffer, error: null }))
        .catch((error) => ({ buffer: null, error }))
    );
  };

  while (nextToLaunch < Math.min(concurrency, chunkCount)) launch(nextToLaunch++);

  try {
    for (let index = 0; index < chunkCount; index += 1) {
      const result = await inFlight.get(index);
      inFlight.delete(index);
      if (result.error) throw result.error;
      if (nextToLaunch < chunkCount) launch(nextToLaunch++);
      if (!res.write(result.buffer)) await once(res, 'drain');
    }
    res.end();
  } catch (error) {
    controller.abort();
    if (!res.destroyed) res.destroy(error);
  }
}

async function storageList(token) {
  const response = await fetch(ALIST + '/api/admin/storage/list', {
    headers: { Authorization: token },
  });
  const payload = await response.json();
  if (payload.code !== 200) throw new Error(payload.message || 'Unable to list AList storages');
  return payload.data?.content || [];
}

function publicStorageStatus(provider, storage) {
  const storageName = String(storage?.remark || '').trim() || provider.displayName;
  return {
    id: provider.id,
    displayName: storageName,
    configured: Boolean(storage),
    healthy: Boolean(storage) && !storage.disabled && (!storage.status || storage.status === 'work'),
    status: storage?.status || '',
    disabled: Boolean(storage?.disabled),
    mountPath: provider.mountPath,
  };
}

async function providerStatus(provider) {
  const token = await alistAdminToken();
  const storages = await storageList(token);
  return publicStorageStatus(provider, storages.find((storage) => storage.mount_path === provider.mountPath));
}

// --- HTTP server -------------------------------------------------------------

const send = (res, code, body, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(body ?? '');
};

const sendJSON = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};

function hasBridgeAuth(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Basic ')) return false;
  let decoded = '';
  try { decoded = Buffer.from(auth.slice(6), 'base64').toString(); } catch { return false; }
  const separator = decoded.indexOf(':');
  if (!(separator > 0 && separator < decoded.length - 1)) return false;
  const remote = String(req.socket.remoteAddress || '');
  if (remote === '127.0.0.1' || remote === '::1' || remote.endsWith('::ffff:127.0.0.1')) return true;
  const normalizedRemote = remote.replace(/^::ffff:/, '');
  if (REMOTE_ALLOW_IP && normalizedRemote === REMOTE_ALLOW_IP) return true;
  if (!REMOTE_AUTH_FILE) return false;
  try { return decoded === fs.readFileSync(REMOTE_AUTH_FILE, 'utf8').trim(); } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  if (!hasBridgeAuth(req)) {
    return send(res, 401, 'Authentication required', { 'WWW-Authenticate': 'Basic realm="Plinth"' });
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/control/storages') {
    if (ONLY_PROVIDER) return send(res, 404, 'Not found');
    try { return sendJSON(res, 200, { providers: await discoverStorages(true) }); }
    catch (error) { return sendJSON(res, 503, { error: error.message }); }
  }
  if (url.pathname === CONTROL_PREFIX || url.pathname.startsWith(CONTROL_PREFIX + '/')) {
    try {
      const suffix = url.pathname.slice(CONTROL_PREFIX.length).split('/').filter(Boolean);
      if (req.method === 'GET' && suffix.length === 0) {
        const result = [];
        for (const provider of providers.values()) {
          if (!/^s[0-9]+$/.test(provider.id)&&(!ONLY_PROVIDER || provider.id === ONLY_PROVIDER)) result.push(await providerStatus(provider));
        }
        return sendJSON(res, 200, { providers: result });
      }
      if (req.method === 'GET' && suffix.length === 1) {
        if (ONLY_PROVIDER && suffix[0] !== ONLY_PROVIDER) return send(res, 404, 'Not found');
        return sendJSON(res, 200, await providerStatus(requireProvider(suffix[0])));
      }
      return sendJSON(res, 404, { error: 'Unknown control endpoint' });
    } catch (error) {
      return sendJSON(res, 400, { error: error.message });
    }
  }

  const dynamicID = /^\/dav\/(s[0-9]+)(?:\/|$)/.exec(url.pathname);
  if(dynamicID&&ONLY_PROVIDER)return send(res,404,'Not found');
  if(url.pathname!==DAV_PREFIX&&!url.pathname.startsWith(DAV_PREFIX+'/'))return send(res,404,'Not found');
  try{await discoverStorages();}catch(error){return send(res,503,'Storage discovery failed');}
  if(dynamicID&&!providers.has(dynamicID[1]))return send(res,404,'Unknown storage');
  let route;
  try{route=davRoute(url.pathname);}catch(error){return send(res,503,'Storage identity unavailable');}
  if (!route) return send(res, 404, 'Not found');
  const { provider, state, providerPath } = route;
  if (ONLY_PROVIDER && provider.id !== ONLY_PROVIDER) return send(res, 404, 'Not found');
  const found = resolve(state, providerPath);
  if (!found) return send(res, 404, 'Not found');
  const { target, parentDir, name } = found;
  // Private, authenticated extension of the shared DAV path API. Existing
  // DAV callers and mutation/version semantics remain unchanged.
  if(req.method==='GET'&&url.searchParams.has('cloudweft_page')){
    if(provider.driver!=='Quark')return sendJSON(res,501,{error:'Native paging unavailable'});
    if(req.headers.authorization!==alistWebDAVAuthorization())return sendJSON(res,403,{error:'Storage authorization required'});
    try{
      const page=Number(url.searchParams.get('cloudweft_page')),size=Number(url.searchParams.get('size')||48);
      const result=await quarkPaging.list(state.storageId,target,page,size,url.searchParams.get('refresh')==='1');
      const items=result.items.map(({fid,category,...item})=>({...item,id:state.idForPath(item.path),parent:target?state.idForPath(target):''}));
      state.save();
      return sendJSON(res,200,{items,total:result.total,next:result.next});
    }catch(error){return sendJSON(res,503,{error:String(error.message).slice(0,180)})}
  }
  if(req.method==='GET'&&url.searchParams.get('cloudweft_direct')==='1'){
    if(provider.driver!=='Quark')return sendJSON(res,200,{url:null});
    if(req.headers.authorization!==alistWebDAVAuthorization())return sendJSON(res,403,{error:'Storage authorization required'});
    try{
      const link=await quarkPaging.publicLink(state.storageId,target);
      return sendJSON(res,200,{url:link?.url||null})
    }catch{return sendJSON(res,200,{url:null})}
  }
  if(req.method==='GET'&&url.searchParams.get('cloudweft_read')==='1'){
    if(provider.driver!=='Quark')return sendJSON(res,501,{error:'Native read unavailable'});
    if(req.headers.authorization!==alistWebDAVAuthorization())return sendJSON(res,403,{error:'Storage authorization required'});
    try{return await directProxyDownload(provider,res,target,req.headers.range||null,await quarkPaging.link(state.storageId,target))}
    catch(error){quarkPaging.forgetLink(state.storageId,target);if(!res.headersSent)return sendJSON(res,503,{error:'Remote file read unavailable'});res.destroy();return}
  }
  const changedPaths=[];
  console.log(`[${provider.id}]`, req.method, providerPath, '->', JSON.stringify(target));

  // Serialize mutations across aliases of the same AList storage. The lock is
  // retained until the upstream response finishes, including streaming PUTs.
  if (['PUT','DELETE','MOVE','MKCOL'].includes(req.method)) {
    const release = await mutationLocks.acquire(state.storageId);
    if (res.destroyed) { release(); return; }
    if(provider.driver==='Quark'){
      changedPaths.push(target||(parentDir?parentDir+'/'+name:name)||'');
      quarkPaging.invalidate(state.storageId,changedPaths);
    }
    let released = false;
    const unlock = () => {
      if (!released) {
        released = true;
        if(changedPaths.length)quarkPaging.invalidate(state.storageId,changedPaths);
        release();
      }
    };
    res.once('finish', unlock);
    res.once('close', unlock);
    if (req.headers['x-cloudweft-base-version'] !== undefined || req.headers['if-none-match'] === '*') {
      const destRel = target || (parentDir ? parentDir + '/' + name : name);
      const probe = await new Promise(resolve => propfindAndRewrite(provider, state, destRel, '0',
        (xml, status) => resolve({xml, status})));
      if (probe.status !== 207 && probe.status !== 404) return send(res, 503, 'Cannot verify remote version');
      const encoded = probe.xml && (probe.xml.match(/<D:getetag>([^<]*)<\/D:getetag>/) || [])[1];
      const current = encoded ? encoded.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null;
      if (probe.status === 207 && current === null) return send(res, 503, 'Remote version unavailable');
      const rejection = checkPrecondition(req.headers, current);
      if (rejection) return send(res, rejection, 'Remote version changed; local data retained');
      if (req.method === 'PUT' && current !== null && req.headers['x-cloudweft-base-version']) {
        try {
          const previousSize = (probe.xml.match(/<D:getcontentlength>(\d+)<\/D:getcontentlength>/) || [])[1];
          await snapshot(path.join(DATA_DIR, 'snapshots'), provider.mountPath + '/' + destRel, current, async () => {
            // Some cloud providers cannot download zero-byte objects. Their
            // authoritative metadata already establishes the complete content.
            if (previousSize === '0') return Readable.from([]);
            let response;
            if (provider.downloadStrategy === 'parallel_direct') {
              const link = await alistFileLink(provider, destRel);
              response = await fetch(link.url, {headers: directDownloadHeaders(provider, link), redirect: 'follow'});
            } else {
              response = await fetch(relToURL(provider, destRel), {headers: {Authorization: alistWebDAVAuthorization()}});
            }
            if (!response.ok) throw new Error('Snapshot read failed: ' + response.status);
            return Readable.fromWeb(response.body);
          });
        } catch (error) { return send(res, 503, 'Cannot preserve prior version: ' + error.message); }
        const after = await new Promise(resolve => propfindAndRewrite(provider, state, destRel, '0',
          (xml, status) => resolve({xml, status})));
        if (after.status !== 207 || !after.xml.includes('<D:getetag>'+encoded+'</D:getetag>'))
          return send(res, 412, 'Remote changed while preserving the prior version');
      }
    }
  }
  switch (req.method) {
    case 'PROPFIND': {
      const depth = req.headers.depth === undefined ? '1' : String(req.headers.depth);
      propfindAndRewrite(provider, state, target, depth, (xml, status, raw) => {
        if (!xml) return send(res, status, raw || 'Not found', { 'Content-Type': 'text/plain' });
        send(res, 207, xml, { 'Content-Type': 'application/xml; charset=utf-8' });
      });
      return;
    }

    case 'GET': {
      if (provider.downloadStrategy === 'parallel_direct') {
        try {
          if (req.headers.range) {
            return await directProxyDownload(provider, res, target, String(req.headers.range));
          }
          return await parallelDirectDownload(provider, res, target);
        } catch (error) {
          console.error(`[${provider.id}] direct download failed:`, error.message);
          if (!res.headersSent) {
            return forward(provider, null, res, 'GET', target, req.headers.range ? { Range: req.headers.range } : {});
          }
          if (!res.destroyed) res.destroy(error);
          return;
        }
      }
      return forward(provider, null, res, 'GET', target, req.headers.range ? { Range: req.headers.range } : {});
    }

    case 'PUT': {
      if (target === null && !(parentDir !== null && name)) return send(res, 409, 'No parent');
      const destRel = target || (parentDir ? parentDir + '/' + name : name);
      if (!destRel) return send(res, 409, 'No parent');
      if (['BaiduNetdisk', 'Quark'].includes(provider.driver)) {
        try {
          await alistUpload(provider, req, destRel);
          return send(res, target === null ? 201 : 204, target === null ? 'Created' : '');
        } catch (error) {
          console.error(`[${provider.id}] upload failed:`, error.message);
          return send(res, 502, error.message);
        }
      }
      return forward(provider, req, res, 'PUT', destRel);
    }

    case 'MKCOL': {
      if (!name) return send(res, 409, 'No parent');
      const destRel = target || (parentDir ? parentDir + '/' + name : name);
      if (!destRel) return send(res, 409, 'No parent');
      if (provider.driver === 'BaiduNetdisk') {
        try {
          await alistMkdir(provider, destRel);
          return send(res, target === null ? 201 : 204, target === null ? 'Created' : '');
        } catch (error) {
          console.error(`[${provider.id}] mkdir failed:`, error.message);
          return send(res, 502, error.message);
        }
      }
      return forward(provider, null, res, 'MKCOL', destRel);
    }

    case 'DELETE': {
      if (target === '') return send(res, 403, 'Refusing to delete the root');
      if (provider.driver === 'BaiduNetdisk') {
        try {
          await alistRemove(provider,target);
          state.removePath(target);
          state.save();
          return send(res, 204, '');
        } catch (error) {
          console.error(`[${provider.id}] delete failed:`, error.message);
          return send(res, 502, error.message);
        }
      }
      const authorization = alistWebDAVAuthorization();
      if (!authorization) return send(res, 503, 'AList admin credential is not configured');
      const upstream = http.request(new URL(relToURL(provider, target)), {
        method: 'DELETE',
        headers: { Authorization: authorization },
      }, (downstream) => {
        if (downstream.statusCode && downstream.statusCode < 300) {
          try{state.removePath(target);state.save();}
          catch(error){downstream.resume();return send(res,503,'Remote deletion completed; identity persistence failed');}
        }
        downstream.resume();
        send(res, downstream.statusCode || 204, '');
      });
      upstream.on('error', (error) => {
        if (!res.headersSent && !res.writableEnded) return send(res, 502, 'Backend error');
        if (!res.destroyed) res.destroy(error);
      });
      upstream.end();
      return;
    }

    case 'MOVE': {
      const rawDestination = req.headers.destination;
      if (!rawDestination) return send(res, 400, 'No Destination');
      const destinationURL = new URL(rawDestination, `http://${req.headers.host}`);
      let destinationRoute;
      try{destinationRoute=davRoute(destinationURL.pathname);}catch(error){return send(res,503,'Storage identity unavailable');}
      if (!destinationRoute || destinationRoute.state.storageId !== state.storageId || (ONLY_PROVIDER&&destinationRoute.provider.id!==ONLY_PROVIDER)) {
        return send(res, 409, 'Cross-provider move is not supported');
      }
      const destination = resolve(destinationRoute.state, destinationRoute.providerPath);
      if (!destination) return send(res, 409, 'Bad Destination');
      const finalRel = destination.target
        || (destination.parentDir !== null
          ? (destination.parentDir ? destination.parentDir + '/' + destination.name : destination.name)
          : null);
      if (finalRel === null || finalRel === undefined) return send(res, 409, 'Bad Destination');
      if (target === finalRel) return send(res, 204, '');
      if(!target||!finalRel||finalRel.startsWith(target+'/')||target.startsWith(finalRel+'/'))return send(res,409,'Invalid move');
      if(provider.driver==='Quark'){
        changedPaths.push(finalRel);
        quarkPaging.invalidate(state.storageId,[finalRel]);
      }
      if ((req.headers.overwrite || 'T') === 'F') {
        const status = await new Promise(resolve => propfindAndRewrite(provider, state, finalRel, '0',
          (_xml, code) => resolve(code)));
        if (status === 207) return send(res, 409, 'Destination already exists');
        if (status !== 404) return send(res, 503, 'Cannot verify destination');
      }

      const applyStateMove=()=>{state.movePath(target,finalRel);state.save();};

      if (provider.driver === 'BaiduNetdisk') {
        try {
          await alistMove(provider, target, finalRel, (req.headers.overwrite || 'T') !== 'F');
          applyStateMove();
          return send(res, 204, '');
        } catch (error) {
          console.error(`[${provider.id}] move failed:`, error.message);
          return send(res, 502, error.message);
        }
      }

      const authorization = alistWebDAVAuthorization();
      if (!authorization) return send(res, 503, 'AList admin credential is not configured');
      const headers = {
        Authorization: authorization,
        Destination: relToURL(provider, finalRel),
        Overwrite: req.headers.overwrite || 'T',
      };
      const upstream = http.request(new URL(relToURL(provider, target)), { method: 'MOVE', headers }, (downstream) => {
        if (downstream.statusCode && downstream.statusCode < 300) {
          try{applyStateMove();}catch(error){downstream.resume();return send(res,503,'Remote move completed; identity persistence failed');}
        }
        downstream.resume();
        send(res, downstream.statusCode || 204, '');
      });
      upstream.on('error', (error) => {
        if (!res.headersSent && !res.writableEnded) return send(res, 502, 'Backend error');
        if (!res.destroyed) res.destroy(error);
      });
      upstream.end();
      return;
    }

    case 'OPTIONS':
      return send(res, 200, '', { DAV: '1', Allow: 'OPTIONS,GET,PUT,DELETE,PROPFIND,MKCOL,MOVE' });

    default:
      return send(res, 405, 'Method not allowed');
  }
});

server.listen(PORT, HOST, () => {
  const routes = [...providers.keys()].filter((id) => !ONLY_PROVIDER || id === ONLY_PROVIDER).map((id) => `/dav/${id}`).join(', ');
  console.log(`alist bridge listening on ${HOST}:${PORT}; providers: ${routes}`);
});
