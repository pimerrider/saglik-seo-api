// Starts the real server locally and checks it stays closed without a valid token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const [port, on] of [[39411, false], [39412, true]]) {
  test('server boots and fails closed, writes ' + (on ? 'on' : 'off'), async t => {
    const env = { ...process.env, PORT: String(port), AUTH0_ALLOWED_SUB: 'mock|1', WP_WRITE_ENABLED: String(on) };
    delete env.WP_API_USERNAME; delete env.WP_API_PASSWORD;
    const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], { env });
    t.after(() => child.kill());
    await new Promise((ok, no) => { child.stdout.once('data', ok); child.once('exit', c => no(new Error('exit ' + c))); });
    const base = 'http://127.0.0.1:' + port;
    assert.equal((await (await fetch(base + '/health')).json()).ok, true);
    const meta = await (await fetch(base + '/.well-known/oauth-protected-resource/mcp')).json();
    assert.deepEqual(meta.scopes_supported, on ? ['read:seo', 'write:wp', 'offline_access'] : ['read:seo', 'offline_access']);
    const post = headers => fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: 'Bearer sahte.token.degeri' })).status, 401);
  });
}
