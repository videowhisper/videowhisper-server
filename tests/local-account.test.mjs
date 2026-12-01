import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../scripts/local-account.mjs', import.meta.url));
test('one disposable account supports media and static signaling without database or CRM', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vws-local-account-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = execFileSync(process.execPath, [script, dir], { encoding: 'utf8' });
  const credential = (await readFile(join(dir, 'demo-token'), 'utf8')).trim();
  const media = JSON.parse(await readFile(join(dir, 'accounts.json'), 'utf8'));
  const lab = await readFile(join(dir, 'lab.env'), 'utf8');
  const signal = await readFile(join(dir, 'signaling.env'), 'utf8');
  assert.equal(media['demo.example'].tokenSha256, createHash('sha256').update(credential).digest('hex'));
  assert.ok(signal.includes('STATIC_ACCOUNT=demo.example\n'));
  assert.ok(signal.includes(`STATIC_TOKEN=${credential}\n`));
  assert.ok(signal.includes('DB_HOST=\n') && signal.includes('STATIC_LOGIN=\n'));
  assert.ok(!lab.includes('VWS_CRM_SETTINGS_URL=') && lab.includes('VWS_SIGNALING_ENV='));
  assert.ok(!output.includes(credential));
  assert.equal((await stat(join(dir, 'signaling.env'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'certs'))).mode & 0o777, 0o700);
  assert.throws(() => execFileSync(process.execPath, [script, dir], { stdio: 'ignore' }));
  assert.equal((await readFile(join(dir, 'demo-token'), 'utf8')).trim(), credential);
});
