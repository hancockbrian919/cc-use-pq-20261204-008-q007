import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { signBody, makeKey } from '../src/trust/signatures.mjs';
import { hash } from '../src/trust/values.mjs';
import { at, declaration, issue, jointConsent, jointOpen, presence, review, room, roster, setupIdentity, signedAct } from './fixture.mjs';

const cli = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'classroom-desk-'));
const db = join(temp, 'demo.sqlite');
try {
  const run = (args, document, exit = 0) => {
    const answer = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '-'],
      { input: JSON.stringify(document), encoding: 'utf8' });
    assert.equal(answer.status, exit, answer.stderr);
    return JSON.parse(exit ? answer.stderr : answer.stdout);
  };
  const put = (id, who, seconds, raw) => run([db, 'submit', who, at(seconds), id], raw).result;
  const view = (name, args, seconds, who = 'audit') => run([db, 'query', who, at(seconds)], { view: name, args });
  const init = run([db, 'init', 'admin', at(0), 'init'], roster).result;
  put('east', 'admin', 1, room());
  const who = setupIdentity(put);
  const session = presence(put, who, 'east-a');
  const first = put('first', who.id, 13, declaration('first', session, who));
  review(put, first, 14);
  const packet = issue(put, first, 15);
  assert.equal('person' in packet.body, false);
  const proposed = put('fair', 'reviewer', 16, { kind: 'exhibit', room: 'east', label: '合成展示',
    starts: at(20), ends: at(200), capacity: 2, desks: ['desk-a'] });
  put('fair-ready', 'admin', 17, { kind: 'approve-exhibit', exhibit: proposed.exhibit, note: '场次审核' });
  const signedIn = put('arrival', 'checker', 20, { kind: 'exhibit-checkin', exhibit: proposed.exhibit, desk: 'desk-a',
    certificate: packet });
  assert.equal(signedIn.seatsLeft, 1);
  const edition = put('edition', 'admin', 21, { kind: 'status-edition', room: 'east', audience: 'showcase', seconds: 100 });
  const isolated = put('pause', 'guardian', 22, { kind: 'suspend', person: who.id, reason: '更换登记公钥' });
  const rejected = run([db, 'submit', who.id, at(23), 'after'], declaration('after', session, who, { topic: 'after', counter: 2 }), 1);
  assert.equal(rejected.code, 'session_active');
  assert.equal(view('verify', { certificate: packet, audience: 'showcase' }, 23, 'checker').status, 'identity-changed');
  assert.equal(view('exhibit', { exhibit: proposed.exhibit }, 23).attended, 1);
  const offline = run(['offline-verify', at(23)], {
    publicKey: init.publicKey, certificate: packet, edition,
    scope: { site: init.site, room: 'east', audience: 'showcase' },
  });
  assert.equal(offline.supportedAt, Date.parse(at(21)));
  assert.equal(offline.eligibleAtEdition, true);
  const key = makeKey();
  const recovery = put('recovery', 'registry', 24, { kind: 'recovery-start', person: who.id, publicKey: key.publicKey, note: '重新核对身份' });
  put('recovery-proved', who.id, 25, { kind: 'recovery-proof', recovery: recovery.recovery,
    signature: signBody(key.privateKey, 'recovery', recovery) });
  const rebound = put('new-key', 'guardian', 26, { kind: 'recovery-confirm', recovery: recovery.recovery, ends: at(900), note: '独立复核' });
  const replacement = presence(put, { ...who, key, credential: rebound.credential }, 'east-a', 'new', 28);
  assert.equal(replacement.epoch, isolated.epoch);
  const historical = view('certificate-chain', { certificate: packet.body.id, material: first.material }, 30);
  assert.equal(historical.proof.proofValid, true);
  assert.equal(historical.status, 'identity-changed');
  const peer = setupIdentity(put, 'student-b', 'east', 31);
  const peerSession = presence(put, peer, 'east-b', 'peer', 34);
  const material = hash('合成共同作品-验收');
  const scheme = [[who.id, '设计'], [peer.id, '实现']];
  const recovered = { ...who, key };
  const opened = put('joint-open', who.id, 37,
    jointOpen('joint-open', replacement, recovered, { counter: 1, topic: 'joint-piece', material, members: scheme }));
  assert.equal(opened.revision, 1);
  assert.deepEqual(opened.awaiting, [who.id, peer.id].sort());
  put('joint-consent-a', who.id, 38,
    jointConsent('joint-consent-a', replacement, recovered, { counter: 2, topic: 'joint-piece', material, members: scheme, scope: '设计' }));
  put('joint-consent-b', peer.id, 39,
    jointConsent('joint-consent-b', peerSession, peer, { counter: 1, topic: 'joint-piece', material, members: scheme, scope: '实现' }));
  const jointEvidence = view('joint-proof', { work: 'joint-open' }, 40, 'reviewer');
  assert.ok(jointEvidence.consents.every((row) => row.proofValid && row.status === 'applicable'));
  put('joint-review', 'reviewer', 41, { kind: 'joint-review', work: 'joint-open', material, decision: 'accept', note: '共同签认齐全' });
  const jointIssued = put('joint-issue', 'reviewer', 42, { kind: 'joint-issue', work: 'joint-open', audience: 'showcase', ends: at(2000) });
  assert.equal(jointIssued.certificates.length, 2);
  for (const cert of jointIssued.certificates) {
    assert.ok(!JSON.stringify(cert.body).includes(who.id) && !JSON.stringify(cert.body).includes(peer.id));
  }
  const jointCertOf = (person) => jointIssued.certificates.find((row) => row.member === person);
  const jointPacket = (person) => { const cert = jointCertOf(person); return { body: cert.body, signature: cert.signature }; };
  const jointFair = put('joint-fair', 'reviewer', 43, { kind: 'exhibit', room: 'east', label: '共同作品验收展',
    starts: at(45), ends: at(300), capacity: 2, desks: ['desk-b'] });
  put('joint-fair-ok', 'admin', 44, { kind: 'approve-exhibit', exhibit: jointFair.exhibit, note: '核准共同展' });
  put('joint-arrival-a', 'checker', 46, { kind: 'exhibit-checkin', exhibit: jointFair.exhibit, desk: 'desk-b', certificate: jointPacket(who.id) });
  put('joint-arrival-b', 'checker', 47, { kind: 'exhibit-checkin', exhibit: jointFair.exhibit, desk: 'desk-b', certificate: jointPacket(peer.id) });
  const withdrawn = put('joint-withdraw', peer.id, 48,
    signedAct('joint-withdraw', peerSession, peer, 2, { kind: 'joint-withdraw', work: 'joint-open', reason: '退出后续展示' }));
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(view('verify', { certificate: jointPacket(peer.id), audience: 'showcase' }, 49, 'checker').status, 'withdrawn');
  assert.equal(view('verify', { certificate: jointPacket(who.id), audience: 'showcase' }, 49, 'checker').status, 'current');
  assert.equal(view('exhibit', { exhibit: jointFair.exhibit }, 49).attended, 2);
  const jointEdition = put('joint-edition', 'admin', 50, { kind: 'status-edition', room: 'east', audience: 'showcase', seconds: 100 });
  const offlineJoint = run(['offline-verify', at(51)], {
    publicKey: init.publicKey, certificate: jointPacket(who.id), edition: jointEdition,
    scope: { site: init.site, room: 'east', audience: 'showcase' },
  });
  assert.equal(offlineJoint.eligibleAtEdition, true);
  const audit = view('audit', {}, 52);
  assert.equal(audit.status, 'verified');
  console.log(JSON.stringify({ arrival: signedIn.seatsLeft, closed: isolated.sessions.length, denied: rejected.code,
    replacementEpoch: replacement.epoch, historical: historical.proof.proofValid,
    joint: { issued: jointIssued.certificates.length, attended: 2, withdrawn: withdrawn.certificate, offline: offlineJoint.eligibleAtEdition },
    verified: audit.through }));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
