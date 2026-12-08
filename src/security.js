import dns from 'node:dns/promises';
import ipaddr from 'ipaddr.js';

const hostCache = new Map();
export const USER_AGENT = 'SiteMirror/1.0.1 (+local website archive)';

function isPublicAddress(address) {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === 'unicast';
  } catch {
    return false;
  }
}

async function isPublicHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }

  const cached = hostCache.get(host);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;

  const check = (async () => {
    if (ipaddr.isValid(host)) return isPublicAddress(host);
    try {
      const records = await dns.lookup(host, { all: true, verbatim: true });
      return records.length > 0 && records.every((record) => isPublicAddress(record.address));
    } catch {
      return false;
    }
  })();

  hostCache.set(host, { promise: check, expiresAt: Date.now() + 30_000 });
  return check;
}

export async function assertPublicHttpUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('URL inválido.');
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Apenas URLs HTTP e HTTPS são permitidos.');
  }
  if (url.username || url.password) {
    throw new Error('URLs com credenciais embutidas não são permitidos.');
  }
  if (!(await isPublicHost(url.hostname))) {
    throw new Error(`O endereço ${url.hostname} não é um destino público permitido.`);
  }
  return url;
}
