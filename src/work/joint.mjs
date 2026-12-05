import { createHmac } from 'node:crypto';
import { authorizeAct, sessionBy } from '../ceremony/sessions.mjs';
import { activeMember, personBy, roomRole } from '../identity/roster.mjs';
import { signBody } from '../trust/signatures.mjs';
import { canonical, code, expect, fields, hash, one, ordered, sha, text, utc } from '../trust/values.mjs';

const audiences = ['classroom', 'showcase'];

export function jointWorkBy(db, id) {
  const work = db.get('SELECT * FROM joint_works WHERE id=?', code(id));
  expect(work, 'joint_work', '未登记共同作品方案');
  return work;
}

export function latestJoint(db, room, topic) {
  return db.get('SELECT * FROM joint_works WHERE room=? AND topic=? ORDER BY revision DESC LIMIT 1', room, topic);
}

export function schemeOf(db, work) {
  return db.all('SELECT person,scope FROM joint_members WHERE work=? ORDER BY person', work);
}

export function applicableConsent(db, work, person, scope) {
  return db.get('SELECT * FROM joint_consents WHERE room=? AND topic=? AND person=? AND material=? AND members=? AND scope=? ' +
    'ORDER BY signed DESC, rowid DESC LIMIT 1', work.room, work.topic, person, work.material, work.members, scope);
}

export function consentState(db, work, member) {
  const consent = applicableConsent(db, work, member.person, member.scope);
  if (!consent) return { state: 'missing', consent: null };
  const who = personBy(db, member.person);
  if (who.suspended !== null || who.epoch !== consent.epoch) return { state: 'identity-changed', consent };
  const membership = db.get('SELECT removed FROM memberships WHERE person=? AND room=?', member.person, work.room);
  if (!membership || membership.removed !== null) return { state: 'membership-ended', consent };
  return { state: 'applicable', consent };
}

function memberList(value) {
  expect(Array.isArray(value) && value.length >= 2 && value.length <= 12, 'scheme_members', '署名成员数量不符');
  const members = value.map((row) => {
    fields(row, ['person', 'scope']);
    return { person: code(row.person), scope: text(row.scope, 60) };
  });
  const ids = members.map((row) => row.person);
  expect(new Set(ids).size === ids.length, 'duplicate', '列表条目重复');
  return members.sort((a, b) => (a.person < b.person ? -1 : a.person > b.person ? 1 : 0));
}

function readiness(db, work) {
  const carried = [];
  const awaiting = [];
  for (const member of schemeOf(db, work.id)) {
    (consentState(db, work, member).state === 'applicable' ? carried : awaiting).push(member.person);
  }
  return { carried, awaiting };
}

function recordRevision(db, ctx, session, topic, material, members, previous, revision, raw) {
  db.run('INSERT INTO joint_works(id,room,topic,revision,previous,material,members,opened,session,proposer,counter,signature) ' +
    'VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', ctx.id, session.room, topic, revision, previous, material,
    canonical(members.map((row) => row.person)), ctx.at, session.id, session.person, raw.counter, raw.signature);
  for (const member of members) db.run('INSERT INTO joint_members VALUES(?,?,?)', ctx.id, member.person, member.scope);
  return jointWorkBy(db, ctx.id);
}

export function openJointWork(db, ctx, raw) {
  fields(raw, ['kind', 'session', 'counter', 'signature', 'topic', 'material', 'members']);
  const topic = code(raw.topic);
  const material = sha(raw.material);
  const members = memberList(raw.members);
  const session = authorizeAct(db, ctx, raw, { kind: 'joint-open', topic, material, members });
  expect(members.some((row) => row.person === session.person), 'scheme_proposer', '提交人须为拟署名成员');
  for (const member of members) activeMember(db, member.person, session.room);
  expect(!latestJoint(db, session.room, topic), 'joint_exists', '该主题已登记共同作品');
  const work = recordRevision(db, ctx, session, topic, material, members, null, 1, raw);
  return { id: work.id, revision: 1, room: work.room, topic, material, members, status: 'collecting', ...readiness(db, work) };
}

export function reviseJointWork(db, ctx, raw) {
  fields(raw, ['kind', 'session', 'counter', 'signature', 'topic', 'material', 'members']);
  const topic = code(raw.topic);
  const material = sha(raw.material);
  const members = memberList(raw.members);
  const session = authorizeAct(db, ctx, raw, { kind: 'joint-revise', topic, material, members });
  const last = latestJoint(db, session.room, topic);
  expect(last, 'joint_work', '未登记共同作品方案');
  expect(db.get('SELECT person FROM joint_members WHERE work=? AND person=?', last.id, session.person),
    'scheme_member', '须由现行方案成员办理修订');
  for (const member of members) activeMember(db, member.person, session.room);
  const key = canonical(members.map((row) => row.person));
  const before = schemeOf(db, last.id);
  expect(last.material !== material || last.members !== key ||
    before.some((row) => row.scope !== members.find((entry) => entry.person === row.person)?.scope),
  'revision_unchanged', '修订没有实际变化');
  const work = recordRevision(db, ctx, session, topic, material, members, last.id, last.revision + 1, raw);
  return { id: work.id, revision: work.revision, room: work.room, topic, material, members,
    previous: last.id, status: 'collecting', ...readiness(db, work) };
}

export function consentJointWork(db, ctx, raw) {
  fields(raw, ['kind', 'session', 'counter', 'signature', 'topic', 'material', 'members', 'scope']);
  const topic = code(raw.topic);
  const material = sha(raw.material);
  const scope = text(raw.scope, 60);
  const members = ordered(raw.members, 2, 12, code);
  const session = authorizeAct(db, ctx, raw, { kind: 'joint-consent', topic, material, members, scope });
  const work = latestJoint(db, session.room, topic);
  expect(work, 'joint_work', '未登记共同作品方案');
  expect(work.decision === null, 'joint_decided', '方案已审核，请按最新修订签认');
  expect(work.material === material && work.members === canonical(members), 'consent_scheme', '签认内容与当前方案不符');
  const mine = schemeOf(db, work.id).find((row) => row.person === session.person);
  expect(mine && mine.scope === scope, 'consent_scope', '本人不在署名方案或参与范围不符');
  const prior = applicableConsent(db, work, session.person, scope);
  expect(!prior || prior.epoch !== session.epoch, 'consent_recorded', '已签认当前方案内容');
  db.run('INSERT INTO joint_consents(id,room,topic,person,material,members,scope,session,credential,epoch,counter,signature,signed) ' +
    'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', ctx.id, session.room, topic, session.person, material, work.members, scope,
    session.id, session.credential, session.epoch, raw.counter, raw.signature, ctx.at);
  return { id: ctx.id, work: work.id, revision: work.revision, person: session.person, status: 'consented', ...readiness(db, work) };
}

export function reviewJointWork(db, ctx, raw) {
  fields(raw, ['kind', 'work', 'material', 'decision', 'note']);
  const work = jointWorkBy(db, raw.work);
  roomRole(db, ctx.actor, work.room, ['reviewer']);
  const last = latestJoint(db, work.room, work.topic);
  expect(work.id === last.id, 'revision_stale', '已有更新的修订方案');
  expect(work.decision === null && sha(raw.material) === work.material, 'review_binding', '审核材料已决定或摘要不符');
  const decision = one(raw.decision, ['accept', 'return']);
  expect(ctx.actor !== sessionBy(db, work.session).witness, 'independent', '审核人需要独立');
  if (decision === 'accept') {
    for (const member of schemeOf(db, work.id)) {
      const { state, consent } = consentState(db, work, member);
      expect(consent, 'consent_missing', '有成员尚未签认当前方案');
      expect(state !== 'identity-changed', 'consent_epoch', '成员身份已更新，需重新签认');
      expect(state === 'applicable', 'member', '该身份不具备此课堂当前成员资格');
      expect(ctx.actor !== sessionBy(db, consent.session).witness, 'independent', '审核人需要独立');
    }
  }
  db.run('UPDATE joint_works SET reviewer=?,decision=?,decided=?,note=? WHERE id=?', ctx.actor, decision, ctx.at, text(raw.note), work.id);
  return { id: work.id, decision, revision: work.revision };
}

function jointPseudonym(db, work, person, audience) {
  const { secret, site } = db.get('SELECT secret,site FROM settings WHERE singleton=1');
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(canonical([site, work.room, audience, work.id, person])).digest('hex');
}

export function issueJointCertificates(db, ctx, raw) {
  fields(raw, ['kind', 'work', 'audience', 'ends']);
  const work = jointWorkBy(db, raw.work);
  roomRole(db, ctx.actor, work.room, ['reviewer']);
  expect(work.decision === 'accept' && work.reviewer === ctx.actor, 'issuance_approval', '仅原审核员可签发通过的方案');
  const last = latestJoint(db, work.room, work.topic);
  expect(work.id === last.id && !db.get('SELECT id FROM certificates WHERE work=?', work.id),
    'issuance_revision', '方案已签发或存在更新版本');
  const audience = one(raw.audience, audiences);
  const expires = utc(raw.ends);
  expect(expires > ctx.at && expires <= ctx.at + 30 * 86400000, 'certificate_time', '证书有效期无效');
  const entries = schemeOf(db, work.id).map((member) => {
    const { state, consent } = consentState(db, work, member);
    expect(consent, 'consent_missing', '有成员尚未签认当前方案');
    expect(state !== 'identity-changed', 'issuance_epoch', '原身份代次已不能签发');
    expect(state === 'applicable', 'member', '该身份不具备此课堂当前成员资格');
    return { member, consent, alias: jointPseudonym(db, work, member.person, audience) };
  });
  const members = entries.map((entry) => ({ alias: entry.alias, scope: entry.member.scope }))
    .sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));
  const { signing } = db.get('SELECT signing FROM settings WHERE singleton=1');
  const certificates = entries.map(({ member, consent, alias }) => {
    const id = 'jc' + hash({ work: work.id, person: member.person, audience }).slice(0, 46);
    const body = { schema: 2, site: ctx.site, id, room: work.room, audience, work: work.id, alias,
      scope: member.scope, material: work.material, members, revision: work.revision, issued: ctx.at, expires };
    const signature = signBody(signing, 'certificate', body);
    db.run('INSERT INTO certificates(id,declaration,work,member,consent,audience,pseudonym,issued,expires,body,signature,reviewed_by,revoked,reason) ' +
      'VALUES(?,NULL,?,?,?,?,?,?,?,?,?,?,NULL,NULL)',
      id, work.id, member.person, consent.id, audience, alias, ctx.at, expires, canonical(body), signature, ctx.actor);
    return { id, member: member.person, alias, body, signature };
  });
  return { work: work.id, audience, expires, certificates };
}

export function withdrawJointMember(db, ctx, raw) {
  fields(raw, ['kind', 'session', 'counter', 'signature', 'work', 'reason']);
  const reason = text(raw.reason);
  const session = authorizeAct(db, ctx, raw, { kind: 'joint-withdraw', work: code(raw.work), reason });
  const work = jointWorkBy(db, raw.work);
  expect(work.room === session.room, 'joint_scope', '会话课堂与共同作品不符');
  expect(db.get('SELECT person FROM joint_members WHERE work=? AND person=?', work.id, session.person),
    'scheme_member', '本人不是该方案署名成员');
  const certificate = db.get('SELECT * FROM certificates WHERE work=? AND member=?', work.id, session.person);
  expect(certificate, 'joint_issued', '该方案尚未发行本人凭证');
  expect(certificate.revoked === null, 'certificate_withdrawn', '凭证已经撤回');
  db.run('UPDATE certificates SET revoked=?,reason=? WHERE id=?', ctx.at, reason, certificate.id);
  return { work: work.id, member: session.person, certificate: certificate.id, status: 'withdrawn' };
}

export function jointState(db, entry) {
  const consent = db.get('SELECT * FROM joint_consents WHERE id=?', entry.consent);
  const who = personBy(db, entry.member);
  if (!consent || who.suspended !== null || who.epoch !== consent.epoch) return 'identity-changed';
  const work = jointWorkBy(db, entry.work);
  const membership = db.get('SELECT removed FROM memberships WHERE person=? AND room=?', entry.member, work.room);
  if (!membership || membership.removed !== null) return 'membership-ended';
  const later = db.get("SELECT id FROM joint_works WHERE room=? AND topic=? AND revision>? AND decision='accept'",
    work.room, work.topic, work.revision);
  return later ? 'superseded' : 'current';
}
