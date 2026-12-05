import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, jointConsent, jointOpen, jointRevise, signedAct } from '../demo/fixture.mjs';
import { makeKey, signBody } from '../src/trust/signatures.mjs';
import { hash } from '../src/trust/values.mjs';
import { offlineStatus } from '../src/review/status-edition.mjs';
import { setup } from './support.mjs';

const packetOf = (certificate) => ({ body: certificate.body, signature: certificate.signature });

function jointParty(f, topic = 'joint') {
  const a = f.identity();
  const b = f.identity('student-b', 'east', 7);
  const sa = f.open(a, 'east-a', 'ja', 10);
  const sb = f.open(b, 'east-b', 'jb', 13);
  const material = hash('合成共同作品-' + topic);
  const members = [[a.id, '设计'], [b.id, '实现']];
  const opened = f.put('joint-open', a.id, 16, jointOpen('joint-open', sa, a, { counter: 1, topic, material, members }));
  return { a, b, sa, sb, material, members, opened };
}

function consentBoth(f, a, sa, b, sb, topic, material, members) {
  f.put('consent-a', a.id, 17, jointConsent('consent-a', sa, a, { counter: 2, topic, material, members, scope: '设计' }));
  f.put('consent-b', b.id, 18, jointConsent('consent-b', sb, b, { counter: 1, topic, material, members, scope: '实现' }));
}

test('joint work collects each member session consent before review and issues per-member credentials', (t) => {
  const f = setup(t);
  const { a, b, sa, sb, material, members, opened } = jointParty(f);
  assert.equal(opened.revision, 1);
  assert.deepEqual(opened.carried, []);
  assert.deepEqual(opened.awaiting, ['student-a', 'student-b']);
  const decide = { kind: 'joint-review', work: 'joint-open', material, decision: 'accept', note: '合成审核' };
  assert.throws(() => f.put('early-review', 'reviewer', 17, decide), { code: 'consent_missing' });
  const consentA = f.put('consent-a', a.id, 18, jointConsent('consent-a', sa, a, { counter: 2, topic: 'joint', material, members, scope: '设计' }));
  assert.deepEqual(consentA.carried, ['student-a']);
  assert.deepEqual(consentA.awaiting, ['student-b']);
  assert.throws(() => f.put('consent-again', a.id, 19,
    jointConsent('consent-again', sa, a, { counter: 3, topic: 'joint', material, members, scope: '设计' })), { code: 'consent_recorded' });
  assert.throws(() => f.put('consent-wrong-scope', b.id, 19,
    jointConsent('consent-wrong-scope', sb, b, { counter: 1, topic: 'joint', material, members, scope: '设计' })), { code: 'consent_scope' });
  const tampered = jointConsent('consent-tampered', sb, b, { counter: 1, topic: 'joint', material, members, scope: '实现' });
  assert.throws(() => f.put('consent-tampered', b.id, 19, { ...tampered, material: hash('改动') }), { code: 'signature' });
  const consentB = f.put('consent-b', b.id, 20, jointConsent('consent-b', sb, b, { counter: 1, topic: 'joint', material, members, scope: '实现' }));
  assert.deepEqual(consentB.carried, ['student-a', 'student-b']);
  assert.deepEqual(consentB.awaiting, []);
  const inbox = f.view('joint-inbox', { room: 'east', state: 'ready' }, 21, 'reviewer');
  assert.deepEqual(inbox.items.map((row) => row.id), ['joint-open']);
  assert.throws(() => f.put('host-review', 'host', 21, decide), { code: 'role' });
  const proof = f.view('joint-proof', { work: 'joint-open' }, 21, 'reviewer');
  assert.equal(proof.proposal.proofValid, true);
  assert.deepEqual(proof.consents.map((row) => row.status), ['applicable', 'applicable']);
  assert.throws(() => f.view('joint-proof', { work: 'joint-open' }, 21, 'west-reviewer'), { code: 'room_scope' });
  assert.equal(f.put('joint-review', 'reviewer', 22, decide).decision, 'accept');
  assert.throws(() => f.put('re-review', 'reviewer', 23, decide), { code: 'review_binding' });
  const issued = f.put('joint-issue', 'reviewer', 24, { kind: 'joint-issue', work: 'joint-open', audience: 'showcase', ends: at(2000) });
  assert.equal(issued.certificates.length, 2);
  const certA = issued.certificates.find((row) => row.member === a.id);
  const certB = issued.certificates.find((row) => row.member === b.id);
  assert.notEqual(certA.alias, certB.alias);
  assert.equal(certA.body.schema, 2);
  assert.deepEqual(certA.body.members, certB.body.members);
  for (const cert of [certA, certB]) {
    assert.ok(!JSON.stringify(cert.body).includes('student'));
    assert.equal(cert.body.material, material);
    assert.equal(cert.body.members.length, 2);
  }
  const packetA = packetOf(certA);
  const packetB = packetOf(certB);
  assert.equal(f.view('verify', { certificate: packetA, audience: 'showcase' }, 25, 'checker').status, 'current');
  assert.throws(() => f.view('verify', { certificate: packetA, audience: 'classroom' }, 25, 'checker'), { code: 'audience' });
  f.put('fair', 'reviewer', 26, { kind: 'exhibit', room: 'east', label: '共同作品展', starts: at(27), ends: at(150), capacity: 2, desks: ['desk-a'] });
  f.put('fair-ok', 'admin', 26, { kind: 'approve-exhibit', exhibit: 'fair', note: '核准' });
  const arrivalA = f.put('arrival-a', 'checker', 28, { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: packetA });
  assert.equal(arrivalA.alias, certA.alias);
  assert.throws(() => f.put('arrival-again', 'checker', 29,
    { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: packetA }), { code: 'exhibit_duplicate' });
  f.put('arrival-b', 'checker', 30, { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: packetB });
  assert.equal(f.view('exhibit', { exhibit: 'fair' }, 31, 'checker').attended, 2);
  const chain = f.view('certificate-chain', { certificate: certA.id, material }, 32);
  assert.equal(chain.work, 'joint-open');
  assert.equal(chain.status, 'current');
  assert.equal(chain.proof.consents.length, 2);
  const mine = f.view('joint-work', { room: 'east', topic: 'joint' }, 33, b.id);
  assert.equal(mine.items[0].certificates.length, 2);
  assert.throws(() => f.view('joint-work', { room: 'east', topic: 'joint' }, 33, 'checker'), { code: 'role' });
  assert.equal(f.view('audit', {}, 34).status, 'verified');
});

test('scheme revisions state exactly which consents carry and which must be re-signed', (t) => {
  const f = setup(t);
  const { a, b, sa, sb, material, members } = jointParty(f);
  consentBoth(f, a, sa, b, sb, 'joint', material, members);
  const revised = f.put('revise-2', a.id, 19,
    jointRevise('revise-2', sa, a, { counter: 3, topic: 'joint', material, members: [[a.id, '设计'], [b.id, '调试']] }));
  assert.deepEqual(revised.carried, ['student-a']);
  assert.deepEqual(revised.awaiting, ['student-b']);
  assert.throws(() => f.put('stale-review', 'reviewer', 20,
    { kind: 'joint-review', work: 'joint-open', material, decision: 'accept', note: 'x' }), { code: 'revision_stale' });
  assert.throws(() => f.put('early-review', 'reviewer', 20,
    { kind: 'joint-review', work: 'revise-2', material, decision: 'accept', note: 'x' }), { code: 'consent_missing' });
  f.put('consent-b2', b.id, 21,
    jointConsent('consent-b2', sb, b, { counter: 2, topic: 'joint', material, members: [[a.id, '设计'], [b.id, '调试']], scope: '调试' }));
  assert.equal(f.put('review-2', 'reviewer', 22,
    { kind: 'joint-review', work: 'revise-2', material, decision: 'accept', note: '确认' }).decision, 'accept');
  const material2 = hash('合成共同作品-v2');
  const revised2 = f.put('revise-3', a.id, 23,
    jointRevise('revise-3', sa, a, { counter: 4, topic: 'joint', material: material2, members: [[a.id, '设计'], [b.id, '调试']] }));
  assert.deepEqual(revised2.carried, []);
  assert.deepEqual(revised2.awaiting, ['student-a', 'student-b']);
  const c = f.identity('student-c', 'east', 24);
  const sc = f.open(c, 'east-c', 'jc', 27);
  const revised3 = f.put('revise-4', a.id, 30,
    jointRevise('revise-4', sa, a, { counter: 5, topic: 'joint', material: material2, members: [[a.id, '设计'], [c.id, '文档']] }));
  assert.deepEqual(revised3.carried, []);
  assert.deepEqual(revised3.awaiting, ['student-a', 'student-c']);
  assert.throws(() => f.put('revise-by-outsider', b.id, 31,
    jointRevise('revise-by-outsider', sb, b, { counter: 3, topic: 'joint', material: material2, members: [[a.id, '设计'], [b.id, '实现']] })),
  { code: 'scheme_member' });
  assert.throws(() => f.put('revise-same', a.id, 32,
    jointRevise('revise-same', sa, a, { counter: 6, topic: 'joint', material: material2, members: [[a.id, '设计'], [c.id, '文档']] })),
  { code: 'revision_unchanged' });
  f.put('consent-a4', a.id, 33,
    jointConsent('consent-a4', sa, a, { counter: 6, topic: 'joint', material: material2, members: [[a.id, '设计'], [c.id, '文档']], scope: '设计' }));
  f.put('consent-c4', c.id, 34,
    jointConsent('consent-c4', sc, c, { counter: 1, topic: 'joint', material: material2, members: [[a.id, '设计'], [c.id, '文档']], scope: '文档' }));
  f.put('review-4', 'reviewer', 35, { kind: 'joint-review', work: 'revise-4', material: material2, decision: 'accept', note: '确认' });
  assert.throws(() => f.put('issue-old', 'reviewer', 36,
    { kind: 'joint-issue', work: 'revise-2', audience: 'showcase', ends: at(2000) }), { code: 'issuance_revision' });
  const issued = f.put('issue-4', 'reviewer', 37, { kind: 'joint-issue', work: 'revise-4', audience: 'showcase', ends: at(2000) });
  assert.deepEqual(issued.certificates.map((row) => row.member).sort(), ['student-a', 'student-c']);
  const view = f.view('joint-work', { room: 'east', topic: 'joint' }, 38, 'reviewer');
  assert.deepEqual(view.items.map((row) => row.revision), [1, 2, 3, 4]);
  assert.equal(view.items[1].decision, 'accept');
  assert.equal(view.items[3].certificates.length, 2);
  assert.equal(f.view('audit', {}, 39).status, 'verified');
});

test('credential rotation before review requires a fresh consent from the recovered session', (t) => {
  const f = setup(t);
  const { a, b, sa, sb, material, members } = jointParty(f);
  consentBoth(f, a, sa, b, sb, 'joint', material, members);
  f.put('pause-b', 'guardian', 19, { kind: 'suspend', person: b.id, reason: '换证复核' });
  const decide = { kind: 'joint-review', work: 'joint-open', material, decision: 'accept', note: 'x' };
  assert.throws(() => f.put('review-suspended', 'reviewer', 20, decide), { code: 'consent_epoch' });
  const inbox = f.view('joint-inbox', { room: 'east', state: 'identity-changed' }, 20, 'reviewer');
  assert.equal(inbox.items[0].id, 'joint-open');
  assert.equal(inbox.items[0].members.find((row) => row.person === b.id).state, 'identity-changed');
  const key = makeKey();
  const recovery = f.put('recovery', 'registry', 21, { kind: 'recovery-start', person: b.id, publicKey: key.publicKey, note: '重新核证' });
  f.put('recovery-proof', b.id, 22, { kind: 'recovery-proof', recovery: recovery.recovery, signature: signBody(key.privateKey, 'recovery', recovery) });
  const rebound = f.put('recovery-ok', 'guardian', 23, { kind: 'recovery-confirm', recovery: recovery.recovery, ends: at(900), note: '核准' });
  assert.throws(() => f.put('review-stale', 'reviewer', 24, decide), { code: 'consent_epoch' });
  const recovered = { ...b, key, credential: rebound.credential };
  const sb2 = f.open(recovered, 'east-b', 'jb2', 25);
  const consent = f.put('consent-b2', b.id, 28,
    jointConsent('consent-b2', sb2, recovered, { counter: 1, topic: 'joint', material, members, scope: '实现' }));
  assert.deepEqual(consent.awaiting, []);
  f.put('joint-review', 'reviewer', 29, decide);
  const issued = f.put('joint-issue', 'reviewer', 30, { kind: 'joint-issue', work: 'joint-open', audience: 'showcase', ends: at(2000) });
  const certA = issued.certificates.find((row) => row.member === a.id);
  const certB = issued.certificates.find((row) => row.member === b.id);
  f.put('pause-a', 'guardian', 31, { kind: 'suspend', person: a.id, reason: '抽查' });
  assert.equal(f.view('verify', { certificate: packetOf(certA), audience: 'showcase' }, 32, 'checker').status, 'identity-changed');
  assert.equal(f.view('verify', { certificate: packetOf(certB), audience: 'showcase' }, 32, 'checker').status, 'current');
  const impact = f.view('impact', { person: b.id, limit: 1 }, 32, 'guardian');
  assert.equal(impact.items[0].joint[0].status, 'current');
  assert.equal(f.view('audit', {}, 33).status, 'verified');
});

test('membership withdrawal before review keeps the evidence and redirects the scheme', (t) => {
  const f = setup(t);
  const a = f.identity();
  const d = f.identity('student-d', 'east', 7);
  const e = f.identity('student-e', 'east', 10);
  const sa = f.open(a, 'east-a', 'pa', 13);
  const sd = f.open(d, 'east-b', 'pd', 16);
  const material = hash('合成共同作品-撤回');
  const members = [[a.id, '设计'], [d.id, '实现']];
  f.put('joint-open', a.id, 19, jointOpen('joint-open', sa, a, { counter: 1, topic: 'joint', material, members }));
  f.put('consent-a', a.id, 20, jointConsent('consent-a', sa, a, { counter: 2, topic: 'joint', material, members, scope: '设计' }));
  f.put('consent-d', d.id, 21, jointConsent('consent-d', sd, d, { counter: 1, topic: 'joint', material, members, scope: '实现' }));
  f.put('remove-d', 'registry', 22, { kind: 'remove-member', person: d.id, room: 'east', note: '课堂资格撤回' });
  const decide = { kind: 'joint-review', work: 'joint-open', material, decision: 'accept', note: 'x' };
  assert.throws(() => f.put('review-removed', 'reviewer', 23, decide), { code: 'member' });
  const proof = f.view('joint-proof', { work: 'joint-open' }, 23, 'reviewer');
  const consentD = proof.consents.find((row) => row.person === d.id);
  assert.equal(consentD.proofValid, true);
  assert.equal(consentD.status, 'membership-ended');
  const revised = f.put('revise-2', a.id, 24,
    jointRevise('revise-2', sa, a, { counter: 3, topic: 'joint', material, members: [[a.id, '设计'], [e.id, '记录']] }));
  assert.deepEqual(revised.carried, []);
  assert.deepEqual(revised.awaiting, ['student-a', 'student-e']);
  const se = f.open(e, 'east-b', 'pe', 25);
  f.put('consent-a2', a.id, 28,
    jointConsent('consent-a2', sa, a, { counter: 4, topic: 'joint', material, members: [[a.id, '设计'], [e.id, '记录']], scope: '设计' }));
  f.put('consent-e', e.id, 29,
    jointConsent('consent-e', se, e, { counter: 1, topic: 'joint', material, members: [[a.id, '设计'], [e.id, '记录']], scope: '记录' }));
  f.put('joint-review', 'reviewer', 30, { kind: 'joint-review', work: 'revise-2', material, decision: 'accept', note: '确认新方案' });
  const issued = f.put('joint-issue', 'reviewer', 31, { kind: 'joint-issue', work: 'revise-2', audience: 'showcase', ends: at(2000) });
  assert.deepEqual(issued.certificates.map((row) => row.member).sort(), ['student-a', 'student-e']);
  const history = f.view('joint-work', { room: 'east', topic: 'joint' }, 32, 'reviewer');
  assert.equal(history.items[0].members.find((row) => row.person === d.id).consentState, 'membership-ended');
  assert.equal(f.view('audit', {}, 33).status, 'verified');
});

test('a member withdrawal keeps the joint signatures and recorded arrivals intact', (t) => {
  const f = setup(t);
  const { a, b, sa, sb, material, members } = jointParty(f);
  consentBoth(f, a, sa, b, sb, 'joint', material, members);
  f.put('joint-review', 'reviewer', 19, { kind: 'joint-review', work: 'joint-open', material, decision: 'accept', note: '确认' });
  const issued = f.put('joint-issue', 'reviewer', 20, { kind: 'joint-issue', work: 'joint-open', audience: 'showcase', ends: at(2000) });
  const certA = issued.certificates.find((row) => row.member === a.id);
  const certB = issued.certificates.find((row) => row.member === b.id);
  const packetA = packetOf(certA);
  const packetB = packetOf(certB);
  f.put('fair', 'reviewer', 21, { kind: 'exhibit', room: 'east', label: '联展一', starts: at(22), ends: at(150), capacity: 3, desks: ['desk-a'] });
  f.put('fair-ok', 'admin', 21, { kind: 'approve-exhibit', exhibit: 'fair', note: '核准' });
  f.put('arrival-a', 'checker', 23, { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: packetA });
  f.put('arrival-b', 'checker', 24, { kind: 'exhibit-checkin', exhibit: 'fair', desk: 'desk-a', certificate: packetB });
  const c = f.identity('student-c', 'east', 25);
  const sc = f.open(c, 'east-c', 'jc', 28);
  assert.throws(() => f.put('withdraw-outsider', c.id, 31,
    signedAct('withdraw-outsider', sc, c, 1, { kind: 'joint-withdraw', work: 'joint-open', reason: '尝试' })), { code: 'scheme_member' });
  const withdrawn = f.put('withdraw-b', b.id, 32,
    signedAct('withdraw-b', sb, b, 2, { kind: 'joint-withdraw', work: 'joint-open', reason: '退出后续展示' }));
  assert.equal(withdrawn.certificate, certB.id);
  assert.throws(() => f.put('withdraw-again', b.id, 33,
    signedAct('withdraw-again', sb, b, 3, { kind: 'joint-withdraw', work: 'joint-open', reason: '重复' })), { code: 'certificate_withdrawn' });
  assert.equal(f.view('verify', { certificate: packetB, audience: 'showcase' }, 34, 'checker').status, 'withdrawn');
  assert.equal(f.view('verify', { certificate: packetA, audience: 'showcase' }, 34, 'checker').status, 'current');
  const ledger = f.view('exhibit', { exhibit: 'fair' }, 34, 'checker');
  assert.equal(ledger.attended, 2);
  assert.equal(ledger.items.find((row) => row.alias === certB.alias).current, false);
  assert.equal(ledger.items.find((row) => row.alias === certA.alias).current, true);
  f.put('fair2', 'reviewer', 35, { kind: 'exhibit', room: 'east', label: '联展二', starts: at(36), ends: at(150), capacity: 2, desks: ['desk-b'] });
  f.put('fair2-ok', 'admin', 35, { kind: 'approve-exhibit', exhibit: 'fair2', note: '核准' });
  assert.throws(() => f.put('arrival-b2', 'checker', 37,
    { kind: 'exhibit-checkin', exhibit: 'fair2', desk: 'desk-b', certificate: packetB }), { code: 'exhibit_certificate' });
  f.put('arrival-a2', 'checker', 38, { kind: 'exhibit-checkin', exhibit: 'fair2', desk: 'desk-b', certificate: packetA });
  const proof = f.view('joint-proof', { work: 'joint-open' }, 39, 'reviewer');
  assert.equal(proof.consents.find((row) => row.person === b.id).proofValid, true);
  f.put('revoke-a', 'reviewer', 40, { kind: 'revoke', certificate: certA.id, note: '材料复核' });
  assert.equal(f.view('verify', { certificate: packetA, audience: 'showcase' }, 41, 'checker').status, 'withdrawn');
  assert.equal(f.view('audit', {}, 42).status, 'verified');
});

test('joint certificates join offline editions, supersede per revision, and stay auditable', (t) => {
  const f = setup(t);
  const { a, b, sa, sb, material, members } = jointParty(f);
  consentBoth(f, a, sa, b, sb, 'joint', material, members);
  f.put('joint-review', 'reviewer', 19, { kind: 'joint-review', work: 'joint-open', material, decision: 'accept', note: '确认' });
  const first = f.put('joint-issue', 'reviewer', 20, { kind: 'joint-issue', work: 'joint-open', audience: 'showcase', ends: at(2000) });
  const certA1 = first.certificates.find((row) => row.member === a.id);
  const edition1 = f.put('edition-1', 'admin', 21, { kind: 'status-edition', room: 'east', audience: 'showcase', seconds: 40 });
  const scope = { site: f.initialized.result.site, room: 'east', audience: 'showcase' };
  const key = f.initialized.result.publicKey;
  const packetA1 = packetOf(certA1);
  assert.equal(offlineStatus(key, packetA1, edition1, scope, Date.parse(at(22))).eligibleAtEdition, true);
  const forged = { body: { ...packetA1.body, members: packetA1.body.members.map((row, index) => index === 0 ? { ...row, scope: '伪造' } : row) },
    signature: packetA1.signature };
  assert.throws(() => offlineStatus(key, forged, edition1, scope, Date.parse(at(22))), { code: 'signature' });
  const understaffed = { body: { ...packetA1.body, members: [packetA1.body.members[0]] }, signature: packetA1.signature };
  assert.throws(() => offlineStatus(key, understaffed, edition1, scope, Date.parse(at(22))), { code: 'certificate_members' });
  const material2 = hash('合成共同作品-二版');
  f.put('revise-2', a.id, 23, jointRevise('revise-2', sa, a, { counter: 3, topic: 'joint', material: material2, members }));
  f.put('consent-a2', a.id, 24, jointConsent('consent-a2', sa, a, { counter: 4, topic: 'joint', material: material2, members, scope: '设计' }));
  f.put('consent-b2', b.id, 25, jointConsent('consent-b2', sb, b, { counter: 2, topic: 'joint', material: material2, members, scope: '实现' }));
  f.put('review-2', 'reviewer', 26, { kind: 'joint-review', work: 'revise-2', material: material2, decision: 'accept', note: '确认' });
  const second = f.put('issue-2', 'reviewer', 27, { kind: 'joint-issue', work: 'revise-2', audience: 'showcase', ends: at(2000) });
  const certA2 = second.certificates.find((row) => row.member === a.id);
  assert.notEqual(certA1.alias, certA2.alias);
  assert.equal(f.view('verify', { certificate: packetA1, audience: 'showcase' }, 28, 'checker').status, 'superseded');
  assert.equal(f.view('verify', { certificate: packetOf(certA2), audience: 'showcase' }, 28, 'checker').status, 'current');
  assert.equal(f.view('audit', {}, 29).status, 'verified');
  f.db.run('UPDATE joint_consents SET counter=counter+50 WHERE id=?', 'consent-b2');
  assert.equal(f.view('audit', {}, 29).problems[0].rule, 'joint-consent-scope');
  f.db.run('UPDATE joint_consents SET counter=counter-50 WHERE id=?', 'consent-b2');
  f.db.run("UPDATE certificates SET reviewed_by='west-reviewer' WHERE id=?", certA2.id);
  assert.equal(f.view('audit', {}, 29).problems[0].rule, 'joint-certificate-review');
  f.db.run("UPDATE certificates SET reviewed_by='reviewer' WHERE id=?", certA2.id);
  f.db.run("UPDATE joint_consents SET scope='改动' WHERE id='consent-a2'");
  assert.equal(f.view('audit', {}, 29).problems[0].rule, 'joint-member-evidence');
  f.db.run("UPDATE joint_consents SET scope='设计' WHERE id='consent-a2'");
  f.identity('student-c', 'east', 30);
  f.db.run("UPDATE joint_works SET proposer='student-c' WHERE id='revise-2'");
  assert.equal(f.view('audit', {}, 33).problems[0].rule, 'joint-proposal-scope');
  f.db.run("UPDATE joint_works SET proposer='student-a' WHERE id='revise-2'");
  assert.equal(f.view('audit', {}, 33).status, 'verified');
});

test('joint scheme registration validates members, proposer, and consent content', (t) => {
  const f = setup(t);
  const a = f.identity();
  const b = f.identity('student-b', 'east', 7);
  const sa = f.open(a, 'east-a', 'ja', 10);
  const material = hash('合成共同作品-校验');
  assert.throws(() => f.put('solo-scheme', a.id, 13,
    jointOpen('solo-scheme', sa, a, { counter: 1, topic: 'joint', material, members: [[a.id, '设计']] })), { code: 'scheme_members' });
  assert.throws(() => f.put('outsider-scheme', a.id, 13,
    jointOpen('outsider-scheme', sa, a, { counter: 1, topic: 'joint', material, members: [[b.id, '设计'], ['student-c', '实现']] })),
  { code: 'scheme_proposer' });
  const c = f.identity('student-c', 'east', 14);
  f.put('remove-c', 'registry', 17, { kind: 'remove-member', person: c.id, room: 'east', note: '退出' });
  assert.throws(() => f.put('removed-scheme', a.id, 18,
    jointOpen('removed-scheme', sa, a, { counter: 1, topic: 'joint', material, members: [[a.id, '设计'], [c.id, '实现']] })), { code: 'member' });
  assert.throws(() => f.put('dup-scheme', a.id, 18,
    jointOpen('dup-scheme', sa, a, { counter: 1, topic: 'joint', material, members: [[a.id, '设计'], [a.id, '实现']] })), { code: 'duplicate' });
  f.put('joint-open', a.id, 19,
    jointOpen('joint-open', sa, a, { counter: 1, topic: 'joint', material, members: [[a.id, '设计'], [b.id, '实现']] }));
  assert.throws(() => f.put('joint-again', a.id, 20,
    jointOpen('joint-again', sa, a, { counter: 2, topic: 'joint', material: hash('另一版'), members: [[a.id, '设计'], [b.id, '实现']] })),
  { code: 'joint_exists' });
  assert.throws(() => f.put('consent-missing', a.id, 21,
    jointConsent('consent-missing', sa, a, { counter: 2, topic: 'other', material, members: [[a.id, '设计'], [b.id, '实现']], scope: '设计' })),
  { code: 'joint_work' });
  assert.throws(() => f.put('consent-wrong', a.id, 21,
    jointConsent('consent-wrong', sa, a, { counter: 2, topic: 'joint', material: hash('别的'), members: [[a.id, '设计'], [b.id, '实现']], scope: '设计' })),
  { code: 'consent_scheme' });
  assert.equal(f.view('audit', {}, 22).status, 'verified');
});
