import { BlockList, isIP } from 'node:net';

export const WEBHOOK_URL_MAX_LENGTH = 500;

export type WebhookUrlProblem =
  | 'INVALID'
  | 'NOT_HTTPS'
  | 'CREDENTIALS'
  | 'PORT'
  | 'IP_ADDRESS'
  | 'INTERNAL_HOST';

const INTERNAL_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'lan',
  'home.arpa',
  'test',
  'invalid',
  'onion',
];

/**
 * DX-578 (SSRF): primera barrera, sobre el texto. La segunda, y la que de
 * verdad protege, es `isPublicAddress` sobre lo que resuelve el DNS en CADA
 * intento de entrega.
 */
export function webhookUrlProblem(raw: string): WebhookUrlProblem | null {
  if (raw.length > WEBHOOK_URL_MAX_LENGTH) return 'INVALID';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'INVALID';
  }
  if (url.protocol !== 'https:') return 'NOT_HTTPS';
  if (url.username || url.password) return 'CREDENTIALS';
  // `URL` deja vacío el puerto por defecto de https (443).
  if (url.port) return 'PORT';
  // `URL` ya normaliza 2130706433, 0x7f.1 o 127.1 a 127.0.0.1.
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host)) return 'IP_ADDRESS';
  if (
    !host.includes('.') ||
    INTERNAL_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))
  ) {
    return 'INTERNAL_HOST';
  }
  return null;
}

const blockedV4 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(net, bits, 'ipv4');
}

// En IPv6 se admite solo el espacio público asignado (2000::/3) y, dentro de
// él, se quitan los rangos que envuelven una IPv4 o no son de Internet.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  blockedV6.addSubnet(net, bits, 'ipv6');
}

/** ¿Es una dirección de Internet a la que se puede mandar un aviso? */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) {
    return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  }
  return false;
}
