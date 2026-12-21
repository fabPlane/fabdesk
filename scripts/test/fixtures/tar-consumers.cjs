// Exercise installed consumers, not copies of their implementation. Also runnable with Node 22.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { Readable } = require('node:stream');
const root = path.resolve(__dirname, '../../..');
const tar = require(path.join(root, 'node_modules/tar'));
const hash = (bytes, algo = 'sha256') => createHash(algo).update(bytes).digest('hex');
async function main() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'tar-consumers-'));
  try {
    const src = path.join(dir, 'src');
    await fs.mkdir(path.join(src, 'package/include/node'), { recursive: true });
    for (const [name, text] of [['gitignore', 'ignore'], ['include/node/node.h', 'header'], ['config.gypi', '{}'], ['skip.txt', 'skip']])
      await fs.writeFile(path.join(src, 'package', name), text);
    const file = path.join(dir, 'headers.tgz');
    await tar.create({ file, cwd: src, gzip: true }, ['package']);
    const bytes = await fs.readFile(file);
    const paths = [];
    await tar.list({ file, onentry: e => paths.push(e.path) });
    assert(paths.includes('package/config.gypi'));
    const fileOut = path.join(dir, 'file'); await fs.mkdir(fileOut);
    await tar.extract({ file, cwd: fileOut, strip: 1 });
    assert.equal(await fs.readFile(path.join(fileOut, 'config.gypi'), 'utf8'), '{}');
    if (process.argv[2] === 'expo') {
      const { extractLocalNpmTarballAsync, extractNpmTarballAsync } = require(path.join(root, 'apps/mobile/node_modules/@expo/cli/build/src/utils/npm.js'));
      const out = path.join(dir, 'expo'); let filtered = 0;
      const digest = await extractLocalNpmTarballAsync(file, { cwd: out, fileList: ['package/gitignore', 'package/skip.txt'], filter: p => { filtered++; return !p.endsWith('skip.txt'); } });
      assert.equal(digest, hash(bytes, 'md5')); assert(filtered > 0);
      assert.deepEqual(await fs.readdir(out), ['.gitignore']);
      for (const data of [Buffer.from('invalid gzip archive'), bytes.subarray(0, bytes.length / 2)])
        await assert.rejects(extractNpmTarballAsync(Readable.from([data]), { cwd: path.join(dir, 'bad-expo') }));
      const error = new Error('fixture input failed');
      await assert.rejects(extractNpmTarballAsync(Readable.from((async function* () { yield bytes.subarray(0, 16); throw error; })()), { cwd: path.join(dir, 'input-error') }), /fixture input failed/);
      await assert.rejects(extractNpmTarballAsync(Readable.from([bytes]), { cwd: path.join(dir, 'filter-error'), filter: () => { throw new Error('fixture filter failed'); } }), /fixture filter failed/);
      console.log('Expo: rename, fileList, filter, checksum, corruption, premature EOF and input errors PASS');
    } else {
      const install = require(path.join(root, 'node_modules/node-gyp/lib/install.js'));
      let mode = 'good'; const requests = [];
      const library = Buffer.from('fixture node.lib');
      const server = createServer((req, res) => {
        requests.push(req.url);
        if (req.url.endsWith('SHASUMS256.txt')) res.end(`${mode === 'checksum' ? '0'.repeat(64) : hash(bytes)}  node-v22.0.0-headers.tar.gz\n` + ['x86', 'x64', 'arm64'].map(arch => `${hash(library)}  win-${arch}/node.lib\n`).join(''));
        else if (req.url.endsWith('node.lib')) res.end(library);
        else res.end(mode === 'corrupt' ? Buffer.from('invalid archive') : mode === 'truncated' ? bytes.subarray(0, bytes.length / 2) : bytes);
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        for (mode of ['good', 'checksum', 'corrupt', 'truncated']) {
          const devDir = path.join(dir, mode);
          const gyp = { opts: { 'dist-url': `http://127.0.0.1:${server.address().port}`, noproxy: '*' }, devDir, version: '12.4.0', package: require(path.join(root, 'node_modules/node-gyp/package.json')), commands: { remove: async () => fs.rm(path.join(devDir, '22.0.0'), { recursive: true, force: true }) } };
          if (mode === 'good') {
            await install(gyp, ['22.0.0']);
            assert.equal(await fs.readFile(path.join(devDir, '22.0.0/include/node/node.h'), 'utf8'), 'header');
            assert.equal(await fs.readFile(path.join(devDir, '22.0.0/config.gypi'), 'utf8'), '{}');
            await assert.rejects(fs.stat(path.join(devDir, '22.0.0/skip.txt')));
            assert(requests.some(p => p.endsWith('SHASUMS256.txt')));
          } else {
            await assert.rejects(install(gyp, ['22.0.0']), mode === 'checksum' ? /checksum/ : undefined);
            await assert.rejects(fs.stat(path.join(devDir, '22.0.0/include/node/node.h')));
          }
        }
      } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
      console.log('node-gyp HTTP install: headers, strip/filter, checksum, rollback, corruption and premature EOF PASS');
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
const timeout = setTimeout(() => { console.error('consumer fixture timed out'); process.exit(1); }, 20000);
main().then(() => clearTimeout(timeout), error => { console.error(error); process.exit(1); });
