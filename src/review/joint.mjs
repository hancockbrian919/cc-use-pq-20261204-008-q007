import { sessionBy } from '../ceremony/sessions.mjs';
import { credentialBy } from '../identity/credentials.mjs';
import { personBy, roomBy, roomRole } from '../identity/roster.mjs';
import { checkSignature } from '../trust/signatures.mjs';
import { code, expect, fields, integer, one } from '../trust/values.mjs';
import { certificateBy, currentState } from '../work/certificates.mjs';
import { consentState, jointWorkBy, schemeOf } from '../work/joint.mjs';
import { verifyPresence } from './status.mjs';

function sessionLineage(db, session, signed, label) {
  const key = credentialBy(db, session.credential);
  expect(key.person === session.person && key.epoch === session.epoch && key.starts <= session.opened &&
    session.expires <= key.ends && session.opened <= signed && signed < session.expires &&
    (session.ended === null || signed <= session.ended), label, '签认与现场会话的身份、位置或时间不符');
  return { challenge: verifyPresence(db, session, key), credential: key };
}

export function jointProof(db, work) {
  const scheme = schemeOf(db, work.id);
  const proposalSession = sessionBy(db, work.session);
  expect(proposalSession.person === work.proposer && proposalSession.room === work.room &&
    proposalSession.counter >= work.counter, 'proposal_lineage', '方案登记与现场会话不符');
  const proposal = sessionLineage(db, proposalSession, work.opened, 'proposal_lineage');
  const action = { kind: work.revision === 1 ? 'joint-open' : 'joint-revise', topic: work.topic,
    material: work.material, members: scheme.map((row) => ({ person: row.person, scope: row.scope })) };
  checkSignature(proposal.credential.pub, 'session-act', {
    action, request: work.id, session: proposalSession.id, person: work.proposer,
    room: work.room, epoch: proposalSession.epoch, counter: work.counter,
  }, work.signature);
  const consents = scheme.map((member) => {
    const { state, consent } = consentState(db, work, member);
    if (!consent) return { person: member.person, scope: member.scope, status: state, proofValid: false };
    const session = sessionBy(db, consent.session);
    expect(session.person === consent.person && session.room === consent.room &&
      session.credential === consent.credential && session.epoch === consent.epoch &&
      session.counter >= consent.counter, 'consent_lineage', '签认与现场会话不符');
    const lineage = sessionLineage(db, session, consent.signed, 'consent_lineage');
    checkSignature(lineage.credential.pub, 'session-act', {
      action: { kind: 'joint-consent', topic: work.topic, material: consent.material,
        members: JSON.parse(consent.members), scope: consent.scope },
      request: consent.id, session: session.id, person: consent.person, room: consent.room,
      epoch: session.epoch, counter: consent.counter,
    }, consent.signature);
    return { person: member.person, scope: member.scope, consent: consent.id, session: session.id,
      challenge: lineage.challenge, signed: consent.signed, epoch: consent.epoch, status: state, proofValid: true };
  });
  return { work: work.id, room: work.room, topic: work.topic, revision: work.revision, material: work.material,
    decision: work.decision, reviewer: work.reviewer, decided: work.decided,
    proposal: { session: proposalSession.id, challenge: proposal.challenge, proposer: work.proposer,
      opened: work.opened, proofValid: true },
    consents };
}

export function jointProofView(db, ctx, raw) {
  fields(raw, ['work']);
  const work = jointWorkBy(db, raw.work);
  roomRole(db, ctx.actor, work.room, ['reviewer', 'audit']);
  return jointProof(db, work);
}

export function jointWorkView(db, ctx, raw) {
  fields(raw, ['room', 'topic']);
  const room = roomBy(db, raw.room);
  const topic = code(raw.topic);
  const revisions = db.all('SELECT * FROM joint_works WHERE room=? AND topic=? ORDER BY revision', room.id, topic);
  expect(revisions.length, 'joint_work', '未登记共同作品方案');
  if (db.get('SELECT role FROM staff WHERE id=?', ctx.actor)) {
    roomRole(db, ctx.actor, room.id, ['reviewer', 'audit', 'admin']);
  } else {
    const person = personBy(db, ctx.actor);
    expect(db.get('SELECT m.person FROM joint_members m JOIN joint_works w ON w.id=m.work ' +
      'WHERE w.room=? AND w.topic=? AND m.person=? LIMIT 1', room.id, topic, person.id),
    'scheme_member', '不是该共同作品成员');
  }
  const items = revisions.map((work) => {
    const members = schemeOf(db, work.id).map((member) => {
      const { state, consent } = consentState(db, work, member);
      return { person: member.person, scope: member.scope, consent: consent?.id ?? null,
        consentState: state, signed: consent?.signed ?? null };
    });
    const certificates = db.all('SELECT id,member,audience,pseudonym AS alias,issued,expires,revoked FROM certificates ' +
      'WHERE work=? ORDER BY member', work.id)
      .map((row) => ({ ...row, status: currentState(db, certificateBy(db, row.id), ctx.at) }));
    return { id: work.id, revision: work.revision, material: work.material, previous: work.previous,
      proposer: work.proposer, opened: work.opened, decision: work.decision, reviewer: work.reviewer,
      decided: work.decided, note: work.note, members, certificates };
  });
  return { room: room.id, topic, items, origin: items[0].id, latest: items.at(-1).id };
}

export function jointInboxView(db, ctx, raw) {
  fields(raw, ['room'], ['after', 'limit', 'state']);
  const room = roomBy(db, raw.room);
  roomRole(db, ctx.actor, room.id, ['reviewer', 'audit']);
  const after = raw.after === undefined ? '' : code(raw.after);
  const limit = integer(raw.limit ?? 25, 1, 100);
  const state = raw.state === undefined ? 'all' : one(raw.state, ['all', 'ready', 'waiting', 'identity-changed']);
  const rows = db.all('SELECT * FROM joint_works w WHERE room=? AND decision IS NULL AND id>? ' +
    'AND revision=(SELECT MAX(revision) FROM joint_works x WHERE x.room=w.room AND x.topic=w.topic) ORDER BY id',
    room.id, after);
  const eligible = rows.map((work) => {
    const members = schemeOf(db, work.id).map((member) => ({ person: member.person, state: consentState(db, work, member).state }));
    const status = members.every((row) => row.state === 'applicable') ? 'ready'
      : members.some((row) => row.state === 'identity-changed' || row.state === 'membership-ended') ? 'identity-changed'
      : 'waiting';
    return { id: work.id, topic: work.topic, revision: work.revision, material: work.material,
      opened: work.opened, status, members };
  }).filter((row) => state === 'all' || row.status === state);
  const items = eligible.slice(0, limit);
  return { room: room.id, items, next: eligible.length > limit ? items.at(-1).id : null };
}
