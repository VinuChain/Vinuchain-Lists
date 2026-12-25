/**
 * registry/apps.json: the VinuChain apps a user can open, with their address, logo and chains
 * (issue #139). Validated by `npm run validate` and validate:package; shipped as raw JSON
 * (`@vinu/registry/registry/apps.json`).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');

const { loadRegistry, ROOT } = require('../../scripts/package/load-registry');
const pv = require('../../scripts/validators/package-validator');

const read = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'registry', 'apps.json'), 'utf8'));
const PNG = name => fs.readFileSync(path.join(ROOT, 'assets', 'apps', name));

describe('registry/apps.json (#139)', function () {
  this.timeout(60_000); // these copy folders, which is slow on a busy machine
  it('lists the apps, with VNS on testnet only and no VinuFinance', () => {
    const { apps } = read();
    expect(apps.map(a => [a.id, a.url, a.logo, a.chainIds])).to.deep.equal([
      ['vinuchain', 'https://www.vinuchain.org', 'assets/vc.png', [207]],
      ['staking', 'https://www.vinuchain.org/staking', 'assets/vc.png', [207]],
      ['vinuswap', 'https://vinuchain.vinuswap.org', 'assets/apps/vinuswap.png', [207]],
      ['vinuearn', 'https://vinuchain.vinuswap.org/earn', 'assets/apps/vinuswap.png', [207]],
      ['vinuexplorer', 'https://mainnet.vinuexplorer.org', 'assets/vc.png', [207]],
      ['vinunft', 'https://www.vinunft.org', 'assets/apps/vinunft.png', [207]],
      ['vns', 'https://www.vinuchain.org/vns', 'assets/vc.png', [206]],
    ]);
    expect(pv.checkApps(ROOT)).to.deep.equal([]);
    expect(pv.checkSchemas(ROOT, { sourcesOnly: true })).to.deep.equal([]);
  });

  // A temp copy of the registry sources, assets and schemas with one change.
  const withCopy = (change) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-apps-'));
    try {
      for (const dir of ['schemas', 'registry', 'labels', 'assets']) fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
      const file = path.join(tmp, 'registry', 'apps.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(data, tmp);
      fs.writeFileSync(file, JSON.stringify(data));
      return [...pv.checkSchemas(tmp, { sourcesOnly: true }), ...pv.checkApps(tmp)].join('\n');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  it('schema: rejects an http url, a logo outside assets/ or not PNG/WebP, an unknown, empty or repeated chain ID, a bad id and an extra field', () => {
    expect(withCopy(() => {})).to.equal('');
    expect(withCopy(d => { d.apps[0].url = 'http://www.vinuchain.org'; })).to.match(/apps\.json\/apps\/0\/url/);
    expect(withCopy(d => { d.apps[0].logo = 'tokens/x.png'; })).to.match(/apps\.json\/apps\/0\/logo/);
    expect(withCopy(d => { d.apps[0].logo = 'assets/apps/x.svg'; })).to.match(/apps\.json\/apps\/0\/logo/);
    expect(withCopy(d => { d.apps[0].chainIds = [1]; })).to.match(/apps\.json\/apps\/0\/chainIds\/0/);
    expect(withCopy(d => { d.apps[0].chainIds = []; })).to.match(/apps\.json\/apps\/0\/chainIds/);
    expect(withCopy(d => { d.apps[0].chainIds = [207, 207]; })).to.match(/apps\.json\/apps\/0\/chainIds/);
    expect(withCopy(d => { d.apps[0].id = 'Vinu Chain'; })).to.match(/apps\.json\/apps\/0\/id/);
    expect(withCopy(d => { d.apps[0].website = 'https://x.example'; })).to.match(/apps\.json\/apps\/0.*additional/i);
  });

  it('rejects a repeated id or url, and a logo that is missing, too big, not square or not what its name says', () => {
    expect(withCopy(d => { d.apps.push({ ...d.apps[0] }); })).to.include('app vinuchain: id listed twice').and.include('app vinuchain: url https://www.vinuchain.org listed twice');
    expect(withCopy(d => { d.apps.push({ ...d.apps[0], id: 'slash', url: 'https://www.vinuchain.org/' }); })).to.include('app slash: url https://www.vinuchain.org/ listed twice');
    expect(withCopy(d => { d.apps.push({ ...d.apps[0], id: 'path', url: 'https://www.vinuchain.org/staking/' }); })).to.equal('app path: url https://www.vinuchain.org/staking/ listed twice');
    expect(withCopy(d => { d.apps[2].logo = 'assets/apps/none.png'; })).to.include('app vinuswap: logo assets/apps/none.png is not in the repository');
    expect(withCopy((d, tmp) => {
      fs.writeFileSync(path.join(tmp, 'assets', 'apps', 'big.png'), Buffer.concat([PNG('vinuswap.png'), Buffer.alloc(110 * 1024)]));
      d.apps[2].logo = 'assets/apps/big.png';
    })).to.match(/app vinuswap: logo assets\/apps\/big\.png is \d+ bytes, over 102400/);
    expect(withCopy((d, tmp) => {
      const wide = Buffer.from(PNG('vinuswap.png'));
      wide.writeUInt32BE(512, 16); // IHDR width
      fs.writeFileSync(path.join(tmp, 'assets', 'apps', 'wide.png'), wide);
      d.apps[2].logo = 'assets/apps/wide.png';
    })).to.include('app vinuswap: logo assets/apps/wide.png must be square and at least 64 px (512x256)');
    expect(withCopy((d, tmp) => {
      const small = Buffer.from(PNG('vinuswap.png'));
      small.writeUInt32BE(63, 16);
      small.writeUInt32BE(63, 20);
      fs.writeFileSync(path.join(tmp, 'assets', 'apps', 'small.png'), small);
      d.apps[2].logo = 'assets/apps/small.png';
    })).to.include('app vinuswap: logo assets/apps/small.png must be square and at least 64 px (63x63)');
    expect(withCopy((d, tmp) => {
      fs.writeFileSync(path.join(tmp, 'assets', 'apps', 'fake.webp'), PNG('vinuswap.png'));
      d.apps[2].logo = 'assets/apps/fake.webp';
    })).to.match(/app vinuswap: logo assets\/apps\/fake\.webp: /);
  });

  it('reports a url the schema accepts but no app should open, and still checks the logo', () => {
    for (const [url, why] of [
      ['https://x.example:99999', 'is not a valid URL: Invalid URL'],
      ['https://[', 'is not a valid URL: Invalid URL'],
      ['https://a%zz', 'is not a valid URL: Invalid URL'],
      ['https://127.0.0.1/', 'hostname is blocked (potential SSRF): 127.0.0.1. IP addresses and local names are not allowed'],
      ['https://www.vinuchain.org@evil.example/', 'must not contain a username or password'],
    ]) {
      expect(withCopy(d => { Object.assign(d.apps[2], { url, logo: 'assets/apps/none.png' }); }), url)
        .to.equal(`app vinuswap: url ${url} ${why}\napp vinuswap: logo assets/apps/none.png is not in the repository`);
    }
  });

  it('reads PNG and WebP sizes', () => {
    expect(pv.imageSize(PNG('vinuswap.png'))).to.deep.equal({ width: 256, height: 256 });
    expect(pv.imageSize(PNG('vinunft.png'))).to.deep.equal({ width: 256, height: 256 });
    // VP8X: canvas width and height minus one, 24-bit little-endian at bytes 24 and 27.
    const vp8x = Buffer.alloc(30);
    vp8x.write('RIFF', 0, 'latin1'); vp8x.write('WEBP', 8, 'latin1'); vp8x.write('VP8X', 12, 'latin1');
    vp8x.writeUIntLE(69999, 24, 3); vp8x.writeUIntLE(299, 27, 3);
    expect(pv.imageSize(vp8x)).to.deep.equal({ width: 70000, height: 300 });
    // VP8 (lossy): 14-bit width and height at bytes 26 and 28; the top two bits are a scale.
    const vp8 = Buffer.alloc(30);
    vp8.write('RIFF', 0, 'latin1'); vp8.write('WEBPVP8 ', 8, 'latin1'); vp8.writeUIntBE(0x9d012a, 23, 3);
    vp8.writeUInt16LE(0x4000 | 200, 26); vp8.writeUInt16LE(0x8000 | 100, 28);
    expect(pv.imageSize(vp8)).to.deep.equal({ width: 200, height: 100 });
    // VP8L (lossless): width and height minus one, 14 bits each from byte 21.
    const vp8l = Buffer.alloc(30);
    vp8l.write('RIFF', 0, 'latin1'); vp8l.write('WEBPVP8L', 8, 'latin1'); vp8l[20] = 0x2f;
    vp8l.writeUInt32LE((99 << 14) | 199, 21);
    expect(pv.imageSize(vp8l)).to.deep.equal({ width: 200, height: 100 });
    // Without the marker before it, a size is not read: PNG's IHDR, VP8's start code, VP8L's signature.
    const noIhdr = Buffer.from(PNG('vinuswap.png'));
    noIhdr[12] = 0;
    vp8[23] = 0;
    vp8l[20] = 0;
    for (const buf of [noIhdr, vp8, vp8l]) expect(pv.imageSize(buf)).to.equal(null);
    expect(pv.imageSize(Buffer.from('not an image at all, not at all'))).to.equal(null);
  });

  it('runs checkApps as part of checkRegistry, so the build refuses a bad list', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-apps-'));
    try {
      for (const dir of ['schemas', 'registry', 'labels', 'assets']) fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
      // The real model: checkRegistry reads token and contract entries from disk only for their schemas.
      const model = loadRegistry(ROOT);
      expect(pv.checkRegistry(model, tmp)).to.deep.equal([]);
      fs.rmSync(path.join(tmp, 'assets', 'apps', 'vinunft.png'));
      expect(pv.checkRegistry(model, tmp)).to.deep.equal(['app vinunft: logo assets/apps/vinunft.png is not in the repository']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('every app url is an https origin or path, with no query or fragment', () => {
    for (const { url } of read().apps) expect(url).to.match(/^https:\/\/[a-z0-9.-]+(\/[a-z0-9/-]*)?$/);
  });
});
