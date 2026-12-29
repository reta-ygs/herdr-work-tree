import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupOwnedHandles, findIsolatedProcesses, hasExactSocketEnv, isIsolatedSocket, isViewArgv } from './hct-live-guard.mjs';

test('isIsolatedSocket rejects unset, empty, shared, and prefix-colliding sockets', () => {
  assert.equal(isIsolatedSocket(undefined, '/tmp/hct.123'), false);
  assert.equal(isIsolatedSocket('', '/tmp/hct.123'), false);
  assert.equal(isIsolatedSocket('   ', '/tmp/hct.123'), false);
  assert.equal(isIsolatedSocket('/tmp/hct.123/core.sock', ''), false);
  assert.equal(isIsolatedSocket('/run/user/1000/hc/core.sock', '/tmp/hct.123'), false);
  assert.equal(isIsolatedSocket('/tmp/hct.123-other/core.sock', '/tmp/hct.123'), false);
  assert.equal(isIsolatedSocket('/tmp/hct.123/../other/core.sock', '/tmp/hct.123'), false);
  assert.equal(isIsolatedSocket('/tmp/hct.123/core.sock', '/tmp/hct.123'), true);
});

test('hasExactSocketEnv and isViewArgv reject partial env matches and unrelated commands', () => {
  const sock = '/tmp/hct.abc/core.sock';
  assert.equal(hasExactSocketEnv(`PATH=/bin\0FOO_HC_SOCKET=${sock}\0`, sock), false);
  assert.equal(hasExactSocketEnv(`PATH=/bin\0HC_SOCKET=${sock}.extra\0`, sock), false);
  assert.equal(hasExactSocketEnv('PATH=/bin\0HC_SOCKET=\0', ''), false);
  assert.equal(hasExactSocketEnv(`PATH=/bin\0HC_SOCKET=${sock}\0HOME=/tmp/hct.abc/home\0`, sock), true);

  assert.equal(isViewArgv(['/nix/store/x-hct-view/bin/hct-view', '--ipc-in-fd', '3', '--state-out', '/tmp/s']), true);
  assert.equal(isViewArgv(['/nix/store/x-node/bin/node', '/nix/store/x-hct/libexec/hct/hct.mjs', 'view']), true);
  assert.equal(isViewArgv(['/nix/store/x-hc/bin/hc', 'events']), true);
  assert.equal(isViewArgv(['/usr/bin/grep', 'hct-view']), false);
  assert.equal(isViewArgv(['/bin/bash', '-c', 'echo hct-view']), false);
});

test('findIsolatedProcesses refuses unsafe sockets and skips unreadable or partial-match PIDs', () => {
  const sock = '/tmp/hct.iso/core.sock';
  const mockProc = {
    listPids: () => ['100', '101', '102', '103', '104'],
    readEnviron: pid => {
      if (pid === '100') return `HC_SOCKET=${sock}\0`;
      if (pid === '101') return `FOO_HC_SOCKET=${sock}\0`;
      if (pid === '102') return `HC_SOCKET=${sock}.other\0`;
      if (pid === '103') throw new Error('EACCES');
      return `HC_SOCKET=${sock}\0`;
    },
    readCmdline: pid => {
      if (pid === '100') return '/nix/store/abc-hct-view/bin/hct-view\x00--ipc-in-fd\x003\x00';
      if (pid === '104') return '/usr/bin/grep\x00hct-view\x00';
      return '/nix/store/abc-hct-view/bin/hct-view\x00--ipc-in-fd\x003\x00';
    },
  };

  assert.deepEqual(findIsolatedProcesses({ socket: '', workDir: '/tmp/hct.iso', matchArgv: isViewArgv, readProc: mockProc }).pids, []);
  assert.deepEqual(findIsolatedProcesses({ socket: '/run/user/1000/hc/core.sock', workDir: '/tmp/hct.iso', matchArgv: isViewArgv, readProc: mockProc }).pids, []);

  const found = findIsolatedProcesses({ socket: sock, workDir: '/tmp/hct.iso', matchArgv: isViewArgv, readProc: mockProc });
  assert.equal(found.ok, true);
  assert.deepEqual(found.pids, ['100']);
});

test('cleanupOwnedHandles only kills exact matching isolated handles and refuses ambiguous or reused handles', async () => {
  const killed = [];
  const baseHandles = [
    { name: 'desk', address: 't1', created_ms: 1000 },
    { name: 'reused', address: 't2', created_ms: 2000 },
    { name: 'unknown', address: 't3', created_ms: null },
    { name: 'unreadable', address: 't4', created_ms: 4000 },
    { name: 'gone', address: 't5', created_ms: 5000 },
  ];

  const unsafe = await cleanupOwnedHandles({
    handles: baseHandles,
    socket: '',
    workDir: '/tmp/hct.iso',
    readTerminal: async () => { throw new Error('must not be called'); },
    killTerminal: async addr => { killed.push(addr); },
  });
  assert.equal(unsafe.ok, false);
  assert.deepEqual(killed, []);
  assert.equal(unsafe.errors.length, 1);

  const shared = await cleanupOwnedHandles({
    handles: baseHandles,
    socket: '/run/user/1000/hc/core.sock',
    workDir: '/tmp/hct.iso',
    readTerminal: async () => { throw new Error('must not be called'); },
    killTerminal: async addr => { killed.push(addr); },
  });
  assert.equal(shared.ok, false);
  assert.deepEqual(killed, []);

  const result = await cleanupOwnedHandles({
    handles: baseHandles,
    socket: '/tmp/hct.iso/core.sock',
    workDir: '/tmp/hct.iso',
    readTerminal: async addr => {
      if (addr === 't1') return { address: 't1', created_ms: 1000, state: 'live' };
      if (addr === 't2') return { address: 't2', created_ms: 9999, state: 'live' };
      if (addr === 't4') throw new Error('transport error');
      if (addr === 't5') throw Object.assign(new Error('not found'), { kind: 'not_found' });
      return null;
    },
    killTerminal: async addr => { killed.push(addr); },
  });

  assert.equal(result.ok, false);
  assert.deepEqual(killed, ['t1']);
  assert.deepEqual(result.closed, ['t1']);
  assert.equal(result.refused.length, 2);
  assert.match(result.refused[0].reason, /識別子が変化/);
  assert.match(result.refused[1].reason, /識別情報が不足/);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /t4: 状態確認に失敗/);
});
