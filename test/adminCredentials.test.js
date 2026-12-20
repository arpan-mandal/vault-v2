'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const dotenv = require('dotenv');
const { initializeAdminCredentials } = require('../lib/adminCredentials');

test('setup generates a lasting per-instance login and preserves unrelated dotenv settings', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-credentials-'));
  const filename = path.join(folder, '.env');
  try {
    const first = initializeAdminCredentials(filename, {});
    assert.match(first.credentials.username, /^admin-[a-f0-9]{6}$/);
    assert.equal(first.credentials.password.length, 32);
    assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
    const repeat = initializeAdminCredentials(filename, {});
    assert.equal(repeat.credentials.showGenerated, true);
    assert.ok(repeat.credentials.password === first.credentials.password);
    assert.ok(repeat.sessionSecret === first.sessionSecret);
    fs.appendFileSync(filename, '# keep this comment\nCUSTOM_VALUE="first\nsecond"\n');
    const special = 'A custom \'quoted\' # password with "symbols"';
    repeat.credentials.set('password', special);
    const saved = dotenv.parse(fs.readFileSync(filename));
    assert.ok(saved.ADMIN_PASSWORD === special);
    assert.equal(saved.CUSTOM_VALUE, 'first\nsecond');
    assert.match(fs.readFileSync(filename, 'utf8'), /# keep this comment/);
    assert.equal(initializeAdminCredentials(filename, { ADMIN_PASSWORD: 'provisioning-override' }).credentials.showGenerated, false);
    assert.ok(initializeAdminCredentials(filename, { ADMIN_PASSWORD: 'provisioning-override' }).credentials.password === special);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('the legacy shared credential is replaced and a managed .env edit takes effect on restart', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-legacy-login-'));
  const filename = path.join(folder, '.env');
  try {
    fs.writeFileSync(filename, 'ADMIN_USERNAME=admin\nADMIN_PASSWORD=changeme\nPORT=3008\n');
    const updated = initializeAdminCredentials(filename, {});
    assert.equal(updated.credentials.username, 'admin');
    assert.ok(updated.credentials.password !== 'changeme');
    assert.equal(updated.credentials.showGenerated, true);
    const text = fs.readFileSync(filename, 'utf8').replace(/^ADMIN_USERNAME=.*$/m, 'ADMIN_USERNAME=edited-admin');
    fs.writeFileSync(filename, text);
    const edited = initializeAdminCredentials(filename, {});
    assert.equal(edited.credentials.username, 'edited-admin');
    assert.equal(edited.credentials.showGenerated, false);
    assert.equal(dotenv.parse(fs.readFileSync(filename)).PORT, '3008');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('console credential changes persist, take effect immediately and revoke existing administrator sessions', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-admin-console-'));
  let child;
  try {
    const root = path.resolve(__dirname, '..');
    for (const name of ['server.js','db.js','lib','public']) fs.cpSync(path.join(root,name),path.join(folder,name),{recursive:true});
    fs.symlinkSync(path.join(root,'node_modules'),path.join(folder,'node_modules'),'dir');

    const probe = createServer();
    probe.listen(0,'127.0.0.1');
    await once(probe,'listening');
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const env = { PATH: process.env.PATH, SERVER_PORT: String(port) };
    const filename = path.join(folder,'.env');
    let stdout = '';
    const launch = () => {
      stdout = '';
      child = spawn(process.execPath,['server.js'],{cwd:folder,env,stdio:['pipe','pipe','pipe']});
      child.stdout.on('data',chunk=>{ stdout += chunk; });
      child.stderr.resume();
    };
    const awaitOutput = async marker => {
      for (let attempt=0; attempt<80 && !stdout.includes(marker); attempt++) await delay(25);
      assert.ok(stdout.includes(marker), 'Expected the startup or command confirmation');
    };
    const stop = async () => {
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child,'exit');
        child.kill();
        await exited;
      }
    };
    const signIn = (username,password) => fetch(`http://127.0.0.1:${port}/login`,{
      method:'POST', headers:{'content-type':'application/json'},body:JSON.stringify({username,password}),
    });
    launch();
    await awaitOutput('VAULT ADMIN LOGIN');
    await awaitOutput('Change credentials');
    assert.ok(stdout.startsWith('\x1b[2J\x1b[H'));
    const original = dotenv.parse(fs.readFileSync(filename));
    assert.ok(stdout.includes(original.ADMIN_PASSWORD));
    const signedIn = await signIn(original.ADMIN_USERNAME,original.ADMIN_PASSWORD);
    assert.equal(signedIn.status,200);
    const cookie = signedIn.headers.get('set-cookie').split(';')[0];

    const nextPassword = 'local example password';
    child.stdin.write(`SETpassword "${nextPassword}"\nSETusername "test-owner"\n`);
    await awaitOutput('Admin username updated.');
    assert.equal((await signIn(original.ADMIN_USERNAME,original.ADMIN_PASSWORD)).status,401);
    assert.equal((await signIn('test-owner',nextPassword)).status,200);
    const check = await fetch(`http://127.0.0.1:${port}/check-auth`,{headers:{cookie}});
    assert.equal((await check.json()).authenticated,false);
    assert.ok(!stdout.includes(nextPassword));
    await stop();
    launch();
    await awaitOutput('Change credentials');
    assert.ok(!stdout.includes('VAULT ADMIN LOGIN'));
    assert.ok(!stdout.includes(nextPassword));
    assert.equal((await signIn('test-owner',nextPassword)).status,200);
    await stop();
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(folder,{recursive:true,force:true});
  }
});
