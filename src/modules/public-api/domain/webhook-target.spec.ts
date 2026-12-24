import { isPublicAddress, webhookUrlProblem } from './webhook-target';

describe('destino de un aviso (DX-578, SSRF)', () => {
  it.each([
    ['https://hooks.example.com/dentalix', null],
    ['https://hooks.example.com:443/x?y=1', null],
    ['http://hooks.example.com/', 'NOT_HTTPS'],
    ['file:///etc/passwd', 'NOT_HTTPS'],
    ['https://u:p@hooks.example.com/', 'CREDENTIALS'],
    ['https://hooks.example.com:5432/', 'PORT'],
    ['https://127.0.0.1/', 'IP_ADDRESS'],
    ['https://2130706433/', 'IP_ADDRESS'],
    ['https://0x7f.1/', 'IP_ADDRESS'],
    ['https://[::1]/', 'IP_ADDRESS'],
    ['https://localhost/', 'INTERNAL_HOST'],
    ['https://db.internal./', 'INTERNAL_HOST'],
    ['https://postgres/', 'INTERNAL_HOST'],
    ['no es una url', 'INVALID'],
    [`https://example.com/${'a'.repeat(500)}`, 'INVALID'],
  ])('%s → %s', (url, problem) => {
    expect(webhookUrlProblem(url)).toBe(problem);
  });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111'])(
    'admite %s',
    (address) => expect(isPublicAddress(address)).toBe(true),
  );

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.31.255.255',
    '192.168.1.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '64:ff9b::7f00:1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '2002:7f00:1::',
    '2001:db8::1',
    'no-es-ip',
  ])('rechaza %s', (address) => expect(isPublicAddress(address)).toBe(false));
});
