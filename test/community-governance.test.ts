import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../prisma/migrations/20261202210000_community_group_governance/migration.sql', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');

test('community and group governance defaults preserve existing access', () => {
  for (const model of ['Community', 'SocialGroup']) {
    const start = schema.indexOf(`model ${model} {`);
    assert.notEqual(start, -1, `${model} model exists`);
    const end = schema.indexOf('\n}', start);
    const block = schema.slice(start, end);
    assert.match(block, /joinPolicy String @default\("OPEN"\)/);
    assert.match(block, /visibility String @default\("PUBLIC"\)/);
    assert.match(block, /maxMembers Int @default\(500\)/);
  }
});

test('existing membership records default to active', () => {
  for (const model of ['CommunityMember', 'GroupMember']) {
    const start = schema.indexOf(`model ${model} {`);
    const end = schema.indexOf('\n}', start);
    assert.match(schema.slice(start, end), /status String @default\("ACTIVE"\)/);
  }
});

test('migration is additive and preserves existing membership data', () => {
  assert.match(migration, /ALTER TABLE `Community`/);
  assert.match(migration, /ALTER TABLE `SocialGroup`/);
  assert.match(migration, /UPDATE `GroupMember` gm[\s\S]*SET gm.`role` = 'OWNER'/);
  assert.doesNotMatch(migration, /\bDROP\s+(TABLE|COLUMN)\b/i);
  assert.doesNotMatch(migration, /DELETE\s+FROM\b/i);
});

test('legacy group owners receive a membership row when their account exists', () => {
  assert.match(migration, /INSERT INTO `GroupMember` \(`id`, `groupId`, `userId`, `role`, `status`, `joinedAt`\)/);
  assert.match(migration, /INNER JOIN `User` ownerUser ON ownerUser.`id` = sg.`ownerId`/);
  assert.match(migration, /LEFT JOIN `GroupMember` gm ON gm.`groupId` = sg.`id` AND gm.`userId` = sg.`ownerId`/);
  assert.match(migration, /WHERE gm.`id` IS NULL/);
});

test('community and group join approval routes are registered', () => {
  assert.match(server, /\/api\/communities\/:id\/members\/:userId\/approve/);
  assert.match(server, /\/api\/communities\/:id\/members\/:userId\/reject/);
  assert.match(server, /\/api\/groups\/:id\/members\/:userId\/approve/);
  assert.match(server, /\/api\/groups\/:id\/members\/:userId\/reject/);
});

test('pending group members cannot use protected messaging and call channels', () => {
  assert.match(server, /member\.status !== 'ACTIVE'/);
  assert.match(server, /isMember as any\)\.status !== 'ACTIVE'/);
  assert.match(server, /member\?\.status === 'ACTIVE'/);
});

test('invite-only and private spaces reject direct join requests', () => {
  assert.match(server, /group\.joinPolicy === 'INVITE_ONLY' \|\| group\.visibility === 'PRIVATE'/);
  assert.match(server, /community\.joinPolicy === 'INVITE_ONLY' \|\| community\.visibility === 'PRIVATE'/);
});

test('only active moderators can approve or reject memberships', () => {
  assert.equal((server.match(/actor\?\.status === 'ACTIVE' && \['OWNER', 'MODERATOR'\]\.includes\(actor\.role\)/g) || []).length, 6);
});

test('invited members must accept before gaining group or community access', () => {
  assert.match(server, /status: 'INVITED'/);
  assert.match(server, /\/api\/groups\/:id\/invitations\/respond/);
  assert.match(server, /\/api\/communities\/:id\/invitations\/respond/);
  assert.match(server, /member\.status !== 'ACTIVE'/);
});

test('group message writes require active membership', () => {
  assert.match(server, /if \(!member \|\| member\.status !== 'ACTIVE'\) return reply\.code\(403\)/);
});

test('legacy community ownership assignment is restricted to configured administrators', () => {
  assert.match(server, /COMMUNITY_GOVERNANCE_ADMIN_USER_IDS/);
  assert.match(server, /assign-legacy-owner/);
  assert.match(server, /if \(community\.ownerId\) return reply\.code\(409\)/);
});

test('membership capacity checks serialize concurrent group and community changes', () => {
  assert.equal((server.match(/SELECT id FROM SocialGroup WHERE id = \$\{id\} FOR UPDATE/g) || []).length >= 5, true);
  assert.equal((server.match(/SELECT id FROM Community WHERE id = \$\{id\} FOR UPDATE/g) || []).length >= 5, true);
  assert.equal((server.match(/prisma\.\$transaction\(async tx =>/g) || []).length >= 6, true);
  assert.match(server, /tx\.groupMember\.count\(\{ where: \{ groupId: id, status: 'ACTIVE' \} \}\)/);
  assert.match(server, /tx\.communityMember\.count\(\{ where: \{ communityId: id, status: 'ACTIVE' \} \}\)/);
});

test('approval permissions are revalidated after acquiring the capacity lock', () => {
  assert.match(server, /const currentActor = await tx\.groupMember\.findUnique/);
  assert.match(server, /const currentActor = await tx\.communityMember\.findUnique/);
  assert.match(server, /currentActor\?\.status === 'ACTIVE'/);
});

test('legacy owner assignment claims only an unowned community atomically', () => {
  assert.match(server, /tx\.community\.updateMany\(\{ where: \{ id, ownerId: null \}/);
  assert.match(server, /if \(claimed\.count !== 1\) return false/);
});


test('private group and community listings expose spaces only to active members', () => {
  assert.equal((server.match(/members: \{ some: \{ userId: req\.user!\.id, status: 'ACTIVE' \} \}/g) || []).length, 2);
  assert.equal((server.match(/members: \{ some: \{ userId: req\.user!\.id, status: 'INVITED' \} \}/g) || []).length, 2);
  assert.match(server, /\/api\/groups\/invitations/);
  assert.match(server, /\/api\/communities\/invitations/);
});

test('membership rejection revalidates moderator permissions inside the locked transaction', () => {
  const groupReject = server.slice(server.indexOf("app.post('/api/groups/:id/members/:userId/reject'"), server.indexOf("app.get('/api/groups/:id/messages'"));
  const communityReject = server.slice(server.indexOf("app.post('/api/communities/:id/members/:userId/reject'"), server.indexOf("app.post('/api/communities/:id/assign-legacy-owner'"));
  assert.match(groupReject, /prisma\.\$transaction\(async tx =>/);
  assert.match(groupReject, /SELECT id FROM SocialGroup WHERE id = \$\{id\} FOR UPDATE/);
  assert.match(groupReject, /tx\.groupMember\.findUnique/);
  assert.match(communityReject, /prisma\.\$transaction\(async tx =>/);
  assert.match(communityReject, /SELECT id FROM Community WHERE id = \$\{id\} FOR UPDATE/);
  assert.match(communityReject, /tx\.communityMember\.findUnique/);
});

test('invitation permissions are revalidated inside the locked transaction', () => {
  const groupInvite = server.slice(server.indexOf("app.post('/api/groups/:id/invitations'"), server.indexOf("app.post('/api/groups/:id/invitations/respond'"));
  const communityInvite = server.slice(server.indexOf("app.post('/api/communities/:id/invitations'"), server.indexOf("app.post('/api/communities/:id/invitations/respond'"));
  assert.match(groupInvite, /prisma\.\$transaction\(async tx =>/);
  assert.match(groupInvite, /SELECT id FROM SocialGroup WHERE id = \$\{id\} FOR UPDATE/);
  assert.match(groupInvite, /tx\.groupMember\.findUnique/);
  assert.match(communityInvite, /prisma\.\$transaction\(async tx =>/);
  assert.match(communityInvite, /SELECT id FROM Community WHERE id = \$\{id\} FOR UPDATE/);
  assert.match(communityInvite, /tx\.communityMember\.findUnique/);
});


test('account deletion is blocked while the user owns groups or communities', () => {
  const route = server.slice(server.indexOf("app.delete('/api/me'"), server.indexOf("app.get('/api/me/export'"));
  assert.match(route, /tx\.socialGroup\.count\(\{ where: \{ ownerId: req\.user!\.id \} \}\)/);
  assert.match(route, /tx\.community\.count\(\{ where: \{ ownerId: req\.user!\.id \} \}\)/);
  assert.match(route, /tx\.creatorTip\.count\(\{ where: \{ senderId: req\.user!\.id \} \}\)/);
  assert.match(route, /tx\.creatorTip\.count\(\{ where: \{ creatorId: req\.user!\.id \} \}\)/);
  assert.match(route, /outstanding tip-history retention/);
});

test('group and community ownership transfers require the current owner and an active target', () => {
  assert.match(server, /\/api\/groups\/:id\/transfer-ownership/);
  assert.match(server, /\/api\/communities\/:id\/transfer-ownership/);
  assert.match(server, /target\.status !== 'ACTIVE'/);
  assert.match(server, /group\.ownerId !== req\.user!\.id/);
  assert.match(server, /community\.ownerId !== req\.user!\.id/);
});

test('group and community owners cannot leave before transferring ownership', () => {
  assert.match(server, /\/api\/groups\/:id\/leave/);
  assert.match(server, /\/api\/communities\/:id\/leave/);
  assert.match(server, /Transfer group ownership before leaving/);
  assert.match(server, /Transfer community ownership before leaving/);
});


test('account deletion locks owned spaces before checking ownership', () => {
  const route = server.slice(server.indexOf("app.delete('/api/me'"), server.indexOf("app.get('/api/me/export'"));
  assert.match(route, /prisma\.\$transaction\(async tx =>/);
    assert.ok(route.includes('SELECT id FROM User WHERE id = ${req.user!.id} FOR UPDATE'));
  assert.match(route, /SELECT id FROM SocialGroup WHERE ownerId = \$\{req\.user!\.id\} FOR UPDATE/);
  assert.match(route, /SELECT id FROM Community WHERE ownerId = \$\{req\.user!\.id\} FOR UPDATE/);
  assert.match(route, /tx\.user\.delete/);
});

test('ownership transfer repairs a missing legacy owner membership atomically', () => {
  assert.match(server, /tx\.groupMember\.upsert\(/);
  assert.match(server, /tx\.communityMember\.upsert\(/);
  assert.match(server, /Repair a missing legacy owner membership/);
});


test('group and community creation serialize against account deletion', () => {
  const groupCreate = server.slice(server.indexOf("app.post('/api/groups'"), server.indexOf("app.get('/api/groups/invitations'"));
  const communityCreate = server.slice(server.indexOf("app.post('/api/communities'"), server.indexOf("app.post('/api/communities/:id/join'"));
  assert.match(groupCreate, /SELECT id FROM User WHERE id = \$\{req\.user!\.id\} FOR UPDATE/);
  assert.match(communityCreate, /SELECT id FROM User WHERE id = \$\{req\.user!\.id\} FOR UPDATE/);
});

test('ownership transfers lock the recipient account against concurrent deletion', () => {
  for (const [start, end] of [
    ["app.post('/api/groups/:id/transfer-ownership'", "app.post('/api/groups/:id/leave'"],
    ["app.post('/api/communities/:id/transfer-ownership'", "app.post('/api/communities/:id/leave'"]
  ]) {
    const route = server.slice(server.indexOf(start), server.indexOf(end));
    assert.ok(route.includes('const lockIds = [req.user!.id, userId].sort()'));
    assert.ok(route.includes('SELECT id FROM User WHERE id = ${lockId} FOR UPDATE'));
    assert.equal(route.split('SELECT id FROM User WHERE id = ${lockId} FOR UPDATE').length - 1, 1);
  }
});


test('ownership transfers lock both accounts in deterministic order before locking the parent space', () => {
  const groupTransfer = server.slice(server.indexOf("app.post('/api/groups/:id/transfer-ownership'"), server.indexOf("app.post('/api/groups/:id/leave'"));
  const communityTransfer = server.slice(server.indexOf("app.post('/api/communities/:id/transfer-ownership'"), server.indexOf("app.post('/api/communities/:id/leave'"));
  for (const route of [groupTransfer, communityTransfer]) {
    const accountLock = route.indexOf('const lockIds = [req.user!.id, userId].sort()');
    const parentLock = route.indexOf('WHERE id = ${id} FOR UPDATE');
    assert.ok(accountLock >= 0 && parentLock > accountLock);
    assert.ok(route.includes('SELECT id FROM User WHERE id = ${lockId} FOR UPDATE'));
  }
});


test('community creation only reports duplicate-name conflicts for unique violations', () => {
  const route = server.slice(server.indexOf("app.post('/api/communities'"), server.indexOf("app.post('/api/communities/:id/join'"));
  assert.match(route, /\(error as any\)\?\.code === 'P2002'/);
  assert.match(route, /Could not create community\. Please try again\./);
  assert.match(route, /req\.log\.error/);
});
