const { expect } = require('chai');
const { rpcOrigin, hideRpcUrl } = require('../../scripts/utils/rpc-origin');

describe('hideRpcUrl', () => {
  for (const [where, url] of [
    ['the path', 'https://rpc.example/v1/SECRET'],
    ['the query string', 'https://rpc.example/?key=SECRET'],
    ['the user info', 'https://user:SECRET@rpc.example'],
    ['a path with a trailing slash', 'https://rpc.example/SECRET/'],
    ['a URL a parser rewrites', 'https://RPC.example:443/a/../SECRET'],
  ]) {
    it(`hides a key in ${where}, every time it appears`, () => {
      for (const given of [url, `  ${url}\r\n`]) {
        for (const form of [url, url.replace(/\/$/, ''), new URL(url).href]) {
          const hidden = hideRpcUrl(`failed: ${form} (requestUrl="${form}")`, given);
          expect(hidden).to.not.include('SECRET');
          expect(hidden.match(/https:\/\/rpc\.example/g), hidden).to.have.length(2);
          expect(hidden).to.match(/^failed: .*requestUrl=/);
        }
      }
    });
  }

  it('hides a long key on its own, as in an error page that repeats the request path', () => {
    const key = 'SECRET0123456789';
    for (const url of [`https://rpc.example/v1/${key}`, `https://rpc.example/v1?key=${key}`, `https://user:${key}@rpc.example/v1`]) {
      expect(hideRpcUrl(`Cannot POST /v1/${key} on v1`, url)).to.equal('Cannot POST /v1/[hidden] on v1');
    }
  });

  it('hides a long key in another case, decoded, or in a URL without a scheme', () => {
    const key = 'Secret%2BKey0123456789';
    for (const url of [`https://RPC.example/v1/${key}`, `rpc.example/v1/${key}`, `rpc.example:8545/v1/${key}`]) {
      for (const form of [url, key, decodeURIComponent(key)]) {
        for (const text of [form, form.toLowerCase()]) {
          expect(hideRpcUrl(`unsupported protocol ${text}`, url), url).to.not.match(/secret|0123456789/i);
        }
      }
    }
  });

  it('gives no origin for a URL without a scheme', () => {
    expect(rpcOrigin('localhost:8545')).to.equal('<invalid RPC URL>');
  });

  it('hides a value that is not a URL, and leaves other text alone', () => {
    expect(hideRpcUrl('bad URL rpc/SECRET', 'rpc/SECRET')).to.equal('bad URL <invalid RPC URL>');
    expect(hideRpcUrl('no URL here', ' ')).to.equal('no URL here');
    expect(hideRpcUrl('https://rpc.example is down', 'https://rpc.example')).to.equal('https://rpc.example is down');
  });
});
