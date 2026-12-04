import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { readMcpb, installMcpb, resolveConfig, missingRequired, mcpName, removeMcpbDir } from '../mcpb.mjs';

const manifest = {
  manifest_version: '0.3', name: 'Mi Extensión', display_name: 'Mi extensión', version: '1.2.0',
  server: {
    type: 'node', entry_point: 'server/index.js',
    mcp_config: {
      command: 'node', args: ['${__dirname}/server/index.js', '--root', '${user_config.dirs}', '--x=${user_config.flag}'],
      env: { TOKEN: '${user_config.token}', OPT: '${user_config.opt}' },
      platform_overrides: { [process.platform]: { env: { PLAT: '1' } } },
    },
  },
  user_config: {
    token: { type: 'string', title: 'Token', sensitive: true, required: true },
    dirs: { type: 'directory', title: 'Carpetas', multiple: true, default: ['${HOME}/a'] },
    flag: { type: 'boolean', title: 'Flag', default: false },
    opt: { type: 'string', title: 'Opcional' },
  },
};

async function makePkg(dir, extra = {}) {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest));
  zip.file('server/index.js', 'console.log(1)');
  for (const [k, v] of Object.entries(extra)) zip.file(k, v);
  const file = path.join(dir, 'x.mcpb');
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  return file;
}

test('mcpName', () => {
  assert.equal(mcpName('Mi Extensión'), 'mi-extensi-n');
  assert.equal(mcpName('@scope/pkg'), 'scope-pkg');
});

test('resolveConfig: variables, listas, booleanos, overrides y opcionales', () => {
  const c = resolveConfig(manifest, '/ext/mi', { token: 'abc', dirs: ['/d1', '/d2'], flag: true });
  assert.equal(c.command, 'node');
  assert.deepEqual(c.args, [path.normalize('/ext/mi/server/index.js'), '--root', '/d1', '/d2', '--x=true']);
  assert.deepEqual(c.env, { TOKEN: 'abc', PLAT: '1' });
  const d = resolveConfig(manifest, '/e', { token: 't' }, { hasNode: false, execPath: '/electron' });
  assert.equal(d.command, '/electron');
  assert.equal(d.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(d.args[2], `${os.homedir()}/a`);
  assert.equal(d.args[3], '--x=false');
});

test('missingRequired', () => {
  assert.deepEqual(missingRequired(manifest, {}), ['Token']);
  assert.deepEqual(missingRequired(manifest, { token: 'x' }), []);
});

test('readMcpb e installMcpb (con zip slip ignorado)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpb-'));
  try {
    const file = await makePkg(tmp, { '../fuera.txt': 'no' });
    const info = await readMcpb(file);
    assert.equal(info.name, 'mi-extensi-n');
    assert.equal(info.userConfig.length, 4);
    assert.ok(info.userConfig.find((u) => u.key === 'token').sensitive);
    const root = path.join(tmp, 'ext');
    await assert.rejects(installMcpb(file, root, {}), /Token/);
    const r = await installMcpb(file, root, { token: 'k' });
    assert.ok(fs.existsSync(path.join(root, r.name, 'server', 'index.js')));
    assert.ok(!fs.existsSync(path.join(root, 'fuera.txt')) && !fs.existsSync(path.join(tmp, 'fuera.txt')));
    assert.equal(r.config.env.TOKEN, 'k');
    await installMcpb(file, root, { token: 'k2' }); // reinstalar sustituye
    removeMcpbDir(root, r.name);
    assert.ok(!fs.existsSync(path.join(root, r.name)));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
