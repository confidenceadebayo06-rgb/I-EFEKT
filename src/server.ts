import 'dotenv/config';
import Fastify, { FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { Server as SocketServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { attachCallSignaling, createIceServersForClient } from './callSignaling.js';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CppRankingEngine } from './engine/CppRankingEngine.js';

const prisma = new PrismaClient();
const rankingEngine = new CppRankingEngine();
const s3 = new S3Client({ region: process.env.S3_REGION || (process.env.S3_ENDPOINT ? 'auto' : 'us-east-1'), endpoint: process.env.S3_ENDPOINT || undefined, forcePathStyle: !!process.env.S3_ENDPOINT, credentials: process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY ? { accessKeyId: process.env.S3_ACCESS_KEY, secretAccessKey: process.env.S3_SECRET_KEY } : undefined });
const mediaBucket = process.env.S3_BUCKET || 'iefekt-media';
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0) throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
const trustProxy: boolean | ((address: string, hop: number) => boolean) = trustProxyHops > 0 ? (_address, hop) => hop < trustProxyHops : false;
const app = Fastify({ logger: true, trustProxy, bodyLimit: 12 * 1024 * 1024 });
const port = Number(process.env.PORT || 3000);
const secret = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'development-only-change-me-please-32chars');
if (process.env.NODE_ENV === 'production' && secret.length < 32) throw new Error('JWT_SECRET must be configured with at least 32 characters in production.');
if (process.env.NODE_ENV === 'production' && !process.env.REDIS_URL) throw new Error('REDIS_URL must be configured in production.');
const limiterRedis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
await limiterRedis.connect();
const socketPubClient = limiterRedis.duplicate();
const socketSubClient = limiterRedis.duplicate();
await Promise.all([socketPubClient.connect(), socketSubClient.connect()]);
const origin = process.env.APP_ORIGIN || 'http://localhost:3000';
const cookieName = 'iefekt_session';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../public');
const mailer = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'localhost', port: Number(process.env.SMTP_PORT || 1025),
  secure: false,
  ...(process.env.SMTP_USER ? { auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } } : {})
});

type SessionUser = { id: string; email: string; handle: string };
declare module 'fastify' { interface FastifyRequest { user: SessionUser | null } }
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const makeToken = (user: SessionUser) => jwt.sign(user, secret, { expiresIn: '7d' });
const cookieOptions = { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: process.env.COOKIE_SECURE === 'true', maxAge: 60 * 60 * 24 * 7 };

await app.register(cookie);
await app.register(cors, { origin, credentials: true });

// Security headers are set centrally so API and static responses receive the same baseline protections.
app.addHook('onSend', async (_req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  reply.header('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  return payload;
});

// Shared Redis fixed-window limits apply consistently across every app replica.
const authRateRules: Array<{ matches: (path: string) => boolean; limit: number; windowMs: number }> = [
  { matches: p => p === '/api/auth/login', limit: 10, windowMs: 15 * 60 * 1000 },
  { matches: p => p === '/api/auth/register', limit: 5, windowMs: 60 * 60 * 1000 },
  { matches: p => p === '/api/auth/forgot-password', limit: 5, windowMs: 60 * 60 * 1000 },
  { matches: p => p === '/api/auth/reset-password', limit: 10, windowMs: 60 * 60 * 1000 },
  { matches: p => p === '/api/auth/verify', limit: 20, windowMs: 60 * 60 * 1000 }
];
const consumeRateLimit = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return { count, ttl }
`;
app.addHook('onRequest', async (req, reply) => {
  const requestPath = req.url.split('?')[0] || req.url;
  const rule = authRateRules.find(candidate => candidate.matches(requestPath));
  if (!rule) return;
  const keyHash = createHash('sha256').update(`${req.ip}:${requestPath}`).digest('hex');
  try {
    const result = await limiterRedis.eval(consumeRateLimit, 1, `iefekt:auth-limit:${keyHash}`, String(rule.windowMs)) as [number, number];
    const count = Number(result[0]);
    const ttlMs = Math.max(0, Number(result[1]));
    const resetAt = Math.ceil((Date.now() + ttlMs) / 1000);
    reply.header('RateLimit-Limit', rule.limit);
    reply.header('RateLimit-Remaining', Math.max(0, rule.limit - count));
    reply.header('RateLimit-Reset', resetAt);
    if (count > rule.limit) {
      reply.header('Retry-After', Math.max(1, Math.ceil(ttlMs / 1000)));
      return reply.code(429).send({ error: 'Too many attempts. Please try again later.' });
    }
  } catch (error) {
    req.log.error({ error }, 'Redis rate limiter unavailable');
    return reply.code(503).send({ error: 'Authentication protection is temporarily unavailable. Please try again shortly.' });
  }
});
await app.register(fastifyStatic, { root: publicDir, prefix: '/' });
app.decorateRequest('user', null);
app.addHook('preHandler', async (req) => {
  const token = req.cookies[cookieName];
  if (token) { try { req.user = jwt.verify(token, secret) as SessionUser; } catch { req.user = null; } }
});
const auth = async (req: FastifyRequest, reply: any) => { if (!req.user) return reply.code(401).send({ error: 'Please sign in to continue.' }); };
const emitSync = async (userId: string, entityType: string, entityId: string) => {
  const row = await prisma.syncChange.create({ data: { userId, entityType, entityId } });
  io.to(`user:${userId}`).emit('sync:changed', { cursor: row.id.toString(), entity_type: entityType, entity_id: entityId });
};
const sendMail = async (to: string, subject: string, html: string) => {
  await mailer.sendMail({ from: process.env.EMAIL_FROM || 'I-EFEKT <no-reply@iefekt.local>', to, subject, html });
};

app.get('/api/health', async (_req, reply) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { ok: true, service: 'iefekt-api', database: 'connected', rankingEngine: rankingEngine.status(), timestamp: new Date().toISOString() };
  } catch (error) {
    const dbError = error as { code?: string; message?: string; name?: string };
    app.log.error({
      errorName: dbError?.name || 'UnknownError',
      errorCode: dbError?.code || null,
      errorMessage: (dbError?.message || String(error)).replace(/mysql:\/\/[^\s]+/gi, 'mysql://[redacted]'),
    }, 'Database health check failed');
    return reply.code(503).send({ ok: false, service: 'iefekt-api', database: 'unavailable' });
  }
});
app.get('/api/engine/status', { preHandler: auth }, async () => ({ ranking: rankingEngine.status(), database: 'MySQL 8.4 via Prisma' }));

app.post('/api/auth/register', async (req, reply) => {
  const schema = z.object({ email: z.string().email().max(254), password: z.string().min(12).max(128), handle: z.string().regex(/^[a-zA-Z0-9_]{3,24}$/), displayName: z.string().min(1).max(60) });
  const parsed = schema.safeParse(req.body); if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid registration details.' });
  const { email, password, handle, displayName } = parsed.data;
  if (await prisma.user.findFirst({ where: { OR: [{ email: email.toLowerCase() }, { handle: handle.toLowerCase() }] } })) return reply.code(409).send({ error: 'Email or handle is already in use.' });
  const user = await prisma.user.create({ data: { email: email.toLowerCase(), passwordHash: await bcrypt.hash(password, 12), handle: handle.toLowerCase(), displayName, } as any });
  const token = randomBytes(32).toString('hex');
  await prisma.verificationToken.create({ data: { userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) } });
  const verifyUrl = `${origin}/api/auth/verify?token=${token}`;
  try { await sendMail(user.email, 'Verify your I-EFEKT email', `<p>Welcome to I-EFEKT.</p><p><a href="${verifyUrl}">Verify your email address</a></p><p>This link expires in 24 hours.</p>`); }
  catch (error) { req.log.error(error, 'Email delivery failed'); }
  return reply.code(201).send({ message: 'Account created. Check your email for the verification link. In local development, open Mailpit at http://localhost:8025.' });
});
app.get('/api/auth/verify', async (req, reply) => {
  const token = String((req.query as any).token || ''); if (!token) return reply.code(400).send({ error: 'Missing verification token.' });
  const record = await prisma.verificationToken.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!record || record.expiresAt < new Date()) return reply.code(400).send({ error: 'Verification link is invalid or expired.' });
  const user = await prisma.$transaction(async tx => {
    const consumed = await tx.verificationToken.deleteMany({ where: { id: record.id, expiresAt: { gt: new Date() } } });
    if (!consumed.count) return null;
    return tx.user.update({ where: { id: record.userId }, data: { emailVerifiedAt: new Date() } });
  });
  if (!user) return reply.code(400).send({ error: 'Verification link is invalid or expired.' });
  reply.setCookie(cookieName, makeToken({ id: user.id, email: user.email, handle: user.handle }), cookieOptions);
  return reply.redirect('/?verified=1');
});
app.post('/api/auth/login', async (req, reply) => {
  const schema = z.object({ email: z.string().email(), password: z.string().min(1) }); const p = schema.safeParse(req.body);
  if (!p.success) return reply.code(400).send({ error: 'Enter a valid email and password.' });
  const user = await prisma.user.findUnique({ where: { email: p.data.email.toLowerCase() } });
  if (!user || !(await bcrypt.compare(p.data.password, user.passwordHash))) return reply.code(401).send({ error: 'Incorrect email or password.' });
  if (!user.emailVerifiedAt) return reply.code(403).send({ error: 'Please verify your email address before signing in.' });
  reply.setCookie(cookieName, makeToken({ id: user.id, email: user.email, handle: user.handle }), cookieOptions);
  return { user: { id: user.id, email: user.email, handle: user.handle, display_name: user.displayName, bio: user.bio, avatar_url: user.avatarUrl } };
});
app.post('/api/auth/logout', async (_req, reply) => { reply.clearCookie(cookieName, { path: '/' }); return { ok: true }; });
app.post('/api/auth/forgot-password', async (req, reply) => {
  const email = String((req.body as any)?.email || '').toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  if (user) { await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } }); const token = randomBytes(32).toString('hex'); await prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60 * 60 * 1000) } }); const url = `${origin}/api/auth/reset-password?token=${token}`; try { await sendMail(email, 'Reset your I-EFEKT password', `<p><a href="${url}">Reset password</a></p><p>This link expires in one hour.</p>`); } catch (e) { req.log.error(e); } }
  return { message: 'If that email is registered, a password reset link has been sent.' };
});
app.post('/api/auth/reset-password', async (req, reply) => {
  const p = z.object({ token: z.string(), password: z.string().min(12).max(128) }).safeParse(req.body); if (!p.success) return reply.code(400).send({ error: 'Provide a valid token and a password of at least 12 characters.' });
  const record = await prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(p.data.token) } }); if (!record || record.expiresAt < new Date()) return reply.code(400).send({ error: 'Reset link is invalid or expired.' });
  const passwordHash = await bcrypt.hash(p.data.password, 12);
  const changed = await prisma.$transaction(async tx => {
    const consumed = await tx.passwordResetToken.deleteMany({ where: { id: record.id, expiresAt: { gt: new Date() } } });
    if (!consumed.count) return false;
    await tx.user.update({ where: { id: record.userId }, data: { passwordHash } });
    await tx.passwordResetToken.deleteMany({ where: { userId: record.userId } });
    return true;
  });
  if (!changed) return reply.code(400).send({ error: 'Reset link is invalid or expired.' });
  return { ok: true, message: 'Password updated. You can now sign in.' };
});

app.get('/api/me', { preHandler: auth }, async (req) => ({ user: await prisma.user.findUnique({ where: { id: req.user!.id }, select: { id: true, email: true, handle: true, displayName: true, bio: true, avatarUrl: true, emailVerifiedAt: true, createdAt: true } }) }));
app.patch('/api/me/profile', { preHandler: auth }, async (req, reply) => {
  const p = z.object({ handle: z.string().regex(/^[a-zA-Z0-9_]{3,24}$/).optional(), displayName: z.string().max(60).optional(), bio: z.string().max(300).optional(), avatarAssetId: z.string().optional() }).safeParse(req.body); if (!p.success) return reply.code(400).send({ error: 'Invalid profile update.' });
  if (p.data.handle && await prisma.user.findFirst({ where: { handle: p.data.handle.toLowerCase(), id: { not: req.user!.id } } })) return reply.code(409).send({ error: 'That handle is unavailable.' });
  const data: any = { ...p.data }; if (data.handle) data.handle = data.handle.toLowerCase(); if (data.avatarAssetId) { const asset = await prisma.mediaAsset.findFirst({ where: { id: data.avatarAssetId, userId: req.user!.id, status: 'uploaded' } }); if (!asset) return reply.code(400).send({ error: 'Media asset is not ready.' }); data.avatarUrl = `${process.env.S3_PUBLIC_URL || ''}/${asset.objectKey}`; delete data.avatarAssetId; }
  const user = await prisma.user.update({ where: { id: req.user!.id }, data }); return { user: { handle: user.handle, display_name: user.displayName, bio: user.bio, avatar_url: user.avatarUrl } };
});
app.delete('/api/me', { preHandler: auth }, async (req, reply) => {
  if ((req.body as any)?.confirm !== 'DELETE MY ACCOUNT') return reply.code(400).send({ error: 'Account deletion confirmation is required.' });
  const deletion = await prisma.$transaction(async tx => {
    // Serialize account deletion against creation and ownership transfers.
    await tx.$queryRaw`SELECT id FROM User WHERE id = ${req.user!.id} FOR UPDATE`;
    // Then lock every currently owned parent row.
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE ownerId = ${req.user!.id} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM Community WHERE ownerId = ${req.user!.id} FOR UPDATE`;
    const [ownedGroups, ownedCommunities, sentTips, receivedTips] = await Promise.all([
      tx.socialGroup.count({ where: { ownerId: req.user!.id } }),
      tx.community.count({ where: { ownerId: req.user!.id } }),
      tx.creatorTip.count({ where: { senderId: req.user!.id } }),
      tx.creatorTip.count({ where: { creatorId: req.user!.id } })
    ]);
    // Tip records intentionally have restrictive user relations; preserve their financial/audit history.
    if (ownedGroups || ownedCommunities || sentTips || receivedTips) {
      return { blocked: true as const, ownedGroups, ownedCommunities, sentTips, receivedTips };
    }
    await tx.user.delete({ where: { id: req.user!.id } });
    return { blocked: false as const };
  });
  if (deletion.blocked) return reply.code(409).send({ error: 'Resolve owned groups/communities and outstanding tip-history retention before deleting this account.', ownedGroups: deletion.ownedGroups, ownedCommunities: deletion.ownedCommunities, sentTips: deletion.sentTips, receivedTips: deletion.receivedTips });
  reply.clearCookie(cookieName, { path: '/' });
  return { ok: true };
});
app.get('/api/me/export', { preHandler: auth }, async (req) => { const user = await prisma.user.findUnique({ where: { id: req.user!.id }, include: { posts: true, memberships: { include: { conversation: { include: { messages: true } } } }, preferences: true, stories: true } }); return { exportedAt: new Date().toISOString(), account: user }; });
app.get('/api/preferences', { preHandler: auth }, async (req) => { const p = await prisma.preference.findUnique({ where: { userId: req.user!.id } }); return { enabled: p?.enabled ?? false, preferences: p?.preferences ?? {} }; });
app.put('/api/preferences', { preHandler: auth }, async (req) => { const body = req.body as any; const p = await prisma.preference.upsert({ where: { userId: req.user!.id }, create: { userId: req.user!.id, enabled: !!body.enabled, preferences: body.preferences || {} }, update: { enabled: !!body.enabled, preferences: body.preferences || {} } }); return { enabled: p.enabled, preferences: p.preferences }; });
app.get('/api/users/search', { preHandler: auth }, async (req) => { const q = String((req.query as any).q || '').trim(); if (q.length < 2) return { users: [] }; const users = await prisma.user.findMany({ where: { id: { not: req.user!.id }, OR: [{ handle: { contains: q } }, { displayName: { contains: q } }] }, take: 20, select: { id: true, handle: true, displayName: true, avatarUrl: true } }); return { users: users.map(u => ({ ...u, display_name: u.displayName })) }; });
app.get('/api/users/discover', { preHandler: auth }, async (req) => {
  const users = await prisma.user.findMany({
    where: { id: { not: req.user!.id } },
    take: 40,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, handle: true, displayName: true, bio: true, avatarUrl: true,
      _count: { select: { posts: true, followsIn: true } }
    }
  });
  const follows = await prisma.follow.findMany({
    where: { followerId: req.user!.id, followingId: { in: users.map(user => user.id) } },
    select: { followingId: true }
  });
  const following = new Set(follows.map(follow => follow.followingId));
  return { users: users.map(user => ({
    id: user.id, handle: user.handle, displayName: user.displayName,
    bio: user.bio, avatarUrl: user.avatarUrl,
    postsCount: user._count.posts, followersCount: user._count.followsIn,
    following: following.has(user.id)
  })) };
});
app.get('/api/users/:id/profile', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const user = await prisma.user.findUnique({
    where: { id },
    select: {
      id: true, handle: true, displayName: true, bio: true, avatarUrl: true,
      createdAt: true, _count: { select: { posts: true, followsIn: true } }
    }
  });
  if (!user) return reply.code(404).send({ error: 'Creator not found.' });
  const [posts, follow] = await Promise.all([
    prisma.post.findMany({
      where: { userId: id }, orderBy: { createdAt: 'desc' }, take: 60,
      include: { _count: { select: { likes: true, comments: true } }, likes: { where: { userId: req.user!.id }, select: { id: true } }, comments: { orderBy: { createdAt: 'desc' }, take: 3, include: { user: { select: { handle: true, displayName: true } } } } }
    }),
    prisma.follow.findUnique({ where: { followerId_followingId: { followerId: req.user!.id, followingId: id } }, select: { id: true } })
  ]);
  return {
    user: { id: user.id, handle: user.handle, displayName: user.displayName, bio: user.bio, avatarUrl: user.avatarUrl, postsCount: user._count.posts, followersCount: user._count.followsIn, following: !!follow },
    posts: posts.map(post => ({ postId: post.id, mediaUrl: post.mediaUrl, mediaType: post.mediaType, caption: post.caption, createdAt: post.createdAt, likes: post._count.likes, commentsCount: post._count.comments, liked: post.likes.length > 0, comments: post.comments.map(comment => ({ id: comment.id, body: comment.body, author: comment.user.displayName || comment.user.handle, createdAt: comment.createdAt })) }))
  };
});


app.get('/api/feed', { preHandler: auth }, async (req) => {
  const [candidates, preference, follows] = await Promise.all([
    prisma.post.findMany({ take: 250, orderBy: { createdAt: 'desc' }, include: { user: true, likes: { where: { userId: req.user!.id } }, _count: { select: { likes: true, comments: true } } } }),
    prisma.preference.findUnique({ where: { userId: req.user!.id }, select: { enabled: true } }),
    prisma.follow.findMany({ where: { followerId: req.user!.id }, select: { followingId: true } })
  ]);
  const followed = new Set(follows.map(f => f.followingId));
  let ordered = candidates;
  if (rankingEngine.status().available && candidates.length) {
    try {
      const now = Date.now();
      const features = candidates.map(post => ({
        affinity: preference?.enabled && followed.has(post.userId) ? 1 : 0,
        freshness: Math.exp(-Math.max(0, now - post.createdAt.getTime()) / 129600000),
        engagement: Math.min(1, Math.log1p(post._count.likes * 2 + post._count.comments) / Math.log1p(500)),
        completion: 0.5,
        negative: 0
      }));
      const indexes = await rankingEngine.rank(features);
      ordered = indexes.flatMap(index => candidates[index] ? [candidates[index]!] : []);
    } catch (error) { req.log.warn({ error }, 'C++ ranking failed; using chronological feed'); }
  }
  return { posts: ordered.slice(0, 50).map(p => ({ postId: p.id, author: p.user.handle, authorId: p.user.id, displayName: p.user.displayName, avatar: p.user.avatarUrl, mediaUrl: p.mediaUrl, mediaType: p.mediaType, caption: p.caption, likes: p._count.likes, commentsCount: p._count.comments, liked: p.likes.length > 0, following: followed.has(p.userId) })), ranking: { engine: rankingEngine.status().available ? 'C++20' : 'chronological-fallback', personalization: preference?.enabled ? 'enabled-by-user' : 'disabled' } };
});
app.get('/api/feed/ranked', { preHandler: auth }, async (req, reply) => {
  const [candidates, preference] = await Promise.all([
    prisma.post.findMany({ take: 250, orderBy: { createdAt: 'desc' }, include: { user: true, likes: { where: { userId: req.user!.id } }, _count: { select: { likes: true, comments: true } } } }),
    prisma.preference.findUnique({ where: { userId: req.user!.id }, select: { enabled: true } })
  ]);
  const follows = preference?.enabled ? await prisma.follow.findMany({ where: { followerId: req.user!.id }, select: { followingId: true } }) : [];
  if (!rankingEngine.status().available) return reply.code(503).send({ error: 'C++ ranking engine is unavailable. Build it with npm run engine:build.', engine: rankingEngine.status() });
  const followed = new Set(follows.map(f => f.followingId));
  const now = Date.now();
  const features = candidates.map(post => {
    const ageHours = Math.max(0, (now - post.createdAt.getTime()) / 3600000);
    const freshness = Math.exp(-ageHours / 36);
    const engagement = Math.min(1, Math.log1p(post._count.likes * 2 + post._count.comments) / Math.log1p(500));
    return { affinity: followed.has(post.userId) ? 1 : 0, freshness, engagement, completion: 0.5, negative: 0 };
  });
  try {
    const order = await rankingEngine.rank(features);
    const posts = order.flatMap(index => { const p = candidates[index]; return p ? [{ postId: p.id, author: p.user.handle, authorId: p.user.id, displayName: p.user.displayName, avatar: p.user.avatarUrl, mediaUrl: p.mediaUrl, mediaType: p.mediaType, caption: p.caption, likes: p._count.likes, commentsCount: p._count.comments, liked: p.likes.length > 0 }] : []; });
    return { posts, ranking: { engine: 'C++20', candidates: candidates.length, personalized: !!preference?.enabled, note: 'Uses follow affinity only when the user has opted in; otherwise ranks by freshness and public engagement.' } };
  } catch (error) { req.log.error(error); return reply.code(503).send({ error: 'C++ ranking request failed.' }); }
});
app.post('/api/posts', { preHandler: auth }, async (req, reply) => { const p = z.object({ mediaUrl: z.string().url(), mediaType: z.string().default('video'), caption: z.string().max(2200).optional(), genre: z.string().optional(), track: z.string().optional(), originalAudio: z.boolean().optional(), filter: z.string().optional(), speed: z.number().min(.25).max(4).optional() }).safeParse(req.body); if (!p.success) return reply.code(400).send({ error: 'Invalid post data. A media URL is required.' }); const post = await prisma.post.create({ data: { ...p.data, userId: req.user!.id } }); await emitSync(req.user!.id, 'post', post.id); io.emit('feed:post-created', { postId: post.id }); return reply.code(201).send({ postId: post.id }); });
app.post('/api/posts/:id/like', { preHandler: auth }, async (req, reply) => { const postId = String((req.params as any).id); const post = await prisma.post.findUnique({ where: { id: postId }, select: { id: true } }); if (!post) return reply.code(404).send({ error: 'Post not found.' }); const exists = await prisma.like.findUnique({ where: { userId_postId: { userId: req.user!.id, postId } } }); if (exists) await prisma.like.delete({ where: { id: exists.id } }); else await prisma.like.create({ data: { userId: req.user!.id, postId } }); await emitSync(req.user!.id, 'like', postId); return { liked: !exists }; });
app.post('/api/posts/:id/comments', { preHandler: auth }, async (req, reply) => { const postId = String((req.params as any).id); const body = String((req.body as any)?.body || '').trim(); if (!body || body.length > 1000) return reply.code(400).send({ error: 'Comment must be 1–1000 characters.' }); const post = await prisma.post.findUnique({ where: { id: postId }, select: { id: true } }); if (!post) return reply.code(404).send({ error: 'Post not found.' }); const comment = await prisma.comment.create({ data: { userId: req.user!.id, postId, body } }); return reply.code(201).send({ comment }); });
app.post('/api/users/:id/follow', { preHandler: auth }, async (req, reply) => { const followingId = (req.params as any).id; if (followingId === req.user!.id) return reply.code(400).send({ error: 'You cannot follow yourself.' }); const targetUser = await prisma.user.findUnique({ where: { id: followingId }, select: { id: true } }); if (!targetUser) return reply.code(404).send({ error: 'Creator not found.' }); const where = { followerId_followingId: { followerId: req.user!.id, followingId } }; const existing = await prisma.follow.findUnique({ where }); if (existing) await prisma.follow.delete({ where: { id: existing.id } }); else await prisma.follow.create({ data: { followerId: req.user!.id, followingId } }); await emitSync(req.user!.id, 'follow', followingId); return { following: !existing }; });
app.post('/api/reports', { preHandler: auth }, async (req, reply) => { const p = z.object({ postId: z.string().optional(), reason: z.string().min(2).max(60), details: z.string().max(1000).optional() }).safeParse(req.body); if (!p.success) return reply.code(400).send({ error: 'Invalid report.' }); const report = await prisma.report.create({ data: { reporterId: req.user!.id, ...p.data } }); return reply.code(201).send({ reportId: report.id, status: report.status }); });
app.get('/api/sync/changes', { preHandler: auth }, async (req) => { const after = BigInt(String((req.query as any).after || '0')); const rows = await prisma.syncChange.findMany({ where: { userId: req.user!.id, id: { gt: after } }, orderBy: { id: 'asc' }, take: 100 }); return { changes: rows.map(r => ({ cursor: r.id.toString(), entity_type: r.entityType, entity_id: r.entityId })), nextCursor: rows.at(-1)?.id.toString() || after.toString() }; });

app.post('/api/conversations', { preHandler: auth }, async (req, reply) => { const ids = Array.isArray((req.body as any)?.memberIds) ? [...new Set([req.user!.id, ...(req.body as any).memberIds.map(String)])] : [req.user!.id]; if (ids.length < 2 || ids.length > 20) return reply.code(400).send({ error: 'Choose between one and nineteen other members.' }); const conversation = await prisma.conversation.create({ data: { members: { create: ids.map(userId => ({ userId })) } } }); return reply.code(201).send({ conversationId: conversation.id }); });
app.get('/api/conversations', { preHandler: auth }, async (req) => { const rows = await prisma.conversation.findMany({ where: { members: { some: { userId: req.user!.id } } }, include: { members: { include: { user: { select: { id: true, handle: true, displayName: true } } } }, messages: { orderBy: { createdAt: 'desc' }, take: 1 } }, orderBy: { createdAt: 'desc' } }); return { conversations: rows.map(c => ({ id: c.id, peers: c.members.filter(m => m.userId !== req.user!.id).map(m => ({ id: m.user.id, handle: m.user.handle, display_name: m.user.displayName })), last_message: c.messages[0]?.body || '' })) }; });
app.get('/api/conversations/:id/messages', { preHandler: auth }, async (req, reply) => { const id = (req.params as any).id; const member = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: id, userId: req.user!.id } } }); if (!member) return reply.code(403).send({ error: 'You are not a member of this conversation.' }); const messages = await prisma.message.findMany({ where: { conversationId: id }, orderBy: { createdAt: 'asc' }, take: 200 }); return { messages: messages.map(m => ({ id: m.id, sender_id: m.senderId, body: m.body, created_at: m.createdAt })) }; });
app.post('/api/conversations/:id/messages', { preHandler: auth }, async (req, reply) => { const id = (req.params as any).id; const member = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: id, userId: req.user!.id } } }); if (!member) return reply.code(403).send({ error: 'You are not a member of this conversation.' }); const body = String((req.body as any)?.body || (req.body as any)?.text || '').trim(); if (!body || body.length > 4000) return reply.code(400).send({ error: 'Message must be 1–4000 characters.' }); const clientId = String((req.body as any)?.clientId || '') || null; const message = await prisma.message.create({ data: { conversationId: id, senderId: req.user!.id, body, clientId } }); const recipients = await prisma.conversationMember.findMany({ where: { conversationId: id }, select: { userId: true } }); for (const r of recipients) { io.to(`user:${r.userId}`).emit('message:new', { conversation_id: id, sender_id: req.user!.id, body, id: message.id }); await emitSync(r.userId, 'message', message.id); } return reply.code(201).send({ messageId: message.id }); });

app.post('/api/stories', { preHandler: auth }, async (req, reply) => {
  const p = z.object({ text: z.string().max(500).optional(), assetId: z.string().optional() }).safeParse(req.body);
  if (!p.success || (!p.data.text?.trim() && !p.data.assetId)) return reply.code(400).send({ error: 'A status needs text or uploaded media.' });
  let mediaUrl: string | undefined;
  if (p.data.assetId) {
    const asset = await prisma.mediaAsset.findFirst({ where: { id: p.data.assetId, userId: req.user!.id, status: 'uploaded' } });
    if (!asset) return reply.code(400).send({ error: 'Uploaded media was not found or is not ready.' });
    mediaUrl = `${(process.env.S3_PUBLIC_URL || '').replace(/\/$/, '')}/${asset.objectKey}`;
  }
  const story = await prisma.story.create({ data: { userId: req.user!.id, text: p.data.text?.trim() || '', mediaUrl, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) }, include: { user: { select: { handle: true, displayName: true, avatarUrl: true } } } });
  io.emit('story:new', story);
  await emitSync(req.user!.id, 'story', story.id);
  return reply.code(201).send({ story });
});
app.get('/api/stories/feed', { preHandler: auth }, async (req) => {
  const stories = await prisma.story.findMany({ where: { expiresAt: { gt: new Date() } }, include: { user: { select: { id: true, handle: true, displayName: true, avatarUrl: true } } }, orderBy: { createdAt: 'asc' }, take: 500 });
  const grouped = new Map<string, any>();
  for (const story of stories) { const key = story.userId; if (!grouped.has(key)) grouped.set(key, { user: story.user, stories: [] }); grouped.get(key).stories.push({ id: story.id, text: story.text, mediaUrl: story.mediaUrl, createdAt: story.createdAt, expiresAt: story.expiresAt }); }
  return { users: [...grouped.values()], stories, viewerId: req.user!.id };
});
app.delete('/api/stories/:id', { preHandler: auth }, async (req, reply) => { const id = (req.params as any).id; const result = await prisma.story.deleteMany({ where: { id, userId: req.user!.id } }); return result.count ? { ok: true } : reply.code(404).send({ error: 'Status not found or not yours.' }); });
app.post('/api/groups', { preHandler: auth }, async (req, reply) => {
  const body = req.body as any;
  const name = String(body?.name || '').trim();
  const memberIds: string[] = []; // Membership is granted only after an explicit invitation is accepted.
  const joinPolicy = ['OPEN', 'APPROVAL', 'INVITE_ONLY'].includes(body?.joinPolicy) ? body.joinPolicy : 'OPEN';
  const visibility = ['PUBLIC', 'PRIVATE'].includes(body?.visibility) ? body.visibility : 'PUBLIC';
  const maxMembers = Number.isInteger(body?.maxMembers) ? Math.min(5000, Math.max(2, body.maxMembers)) : 500;
  if (!name || name.length > 80) return reply.code(400).send({ error: 'Group name is required.' });
  const ids = [...new Set([req.user!.id, ...memberIds])];
  if (ids.length > maxMembers) return reply.code(400).send({ error: 'The selected members exceed this group capacity.' });
  const group = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM User WHERE id = ${req.user!.id} FOR UPDATE`;
    return tx.socialGroup.create({ data: {
      name, description: String(body?.description || '').slice(0, 1000),
      category: String(body?.category || 'GENERAL').slice(0, 40),
      purpose: String(body?.purpose || '').slice(0, 1000), rules: String(body?.rules || '').slice(0, 10000),
      joinPolicy, visibility, maxMembers, ownerId: req.user!.id,
      members: { create: ids.map(userId => ({ userId, role: userId === req.user!.id ? 'OWNER' : 'MEMBER', status: 'ACTIVE' })) }
    } });
  });
  return reply.code(201).send({ group });
});
app.get('/api/groups/invitations', { preHandler: auth }, async (req) => ({ invitations: await prisma.socialGroup.findMany({
  where: { members: { some: { userId: req.user!.id, status: 'INVITED' } } },
  select: { id: true, name: true, description: true, category: true, visibility: true, createdAt: true }
}) }));
app.get('/api/groups', { preHandler: auth }, async (req) => ({ groups: await prisma.socialGroup.findMany({
  where: { OR: [{ visibility: 'PUBLIC' }, { ownerId: req.user!.id }, { members: { some: { userId: req.user!.id, status: 'ACTIVE' } } }] },
  include: { _count: { select: { members: { where: { status: 'ACTIVE' } } } }, members: { where: { userId: req.user!.id, status: 'ACTIVE' }, select: { status: true, role: true } } },
  orderBy: { createdAt: 'desc' }
}) }));
app.post('/api/groups/:id/join', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE id = ${id} FOR UPDATE`;
    const group = await tx.socialGroup.findUnique({ where: { id } });
    if (!group || group.joinPolicy === 'INVITE_ONLY' || group.visibility === 'PRIVATE') return { kind: 'unavailable' as const };
    if (group.ownerId === req.user!.id) return { kind: 'joined' as const, status: 'ACTIVE' };
    const existing = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
    if (existing) return { kind: 'exists' as const, status: existing.status };
    const activeCount = await tx.groupMember.count({ where: { groupId: id, status: 'ACTIVE' } });
    if (activeCount >= group.maxMembers) return { kind: 'full' as const };
    const status = group.joinPolicy === 'APPROVAL' ? 'PENDING' : 'ACTIVE';
    await tx.groupMember.create({ data: { groupId: id, userId: req.user!.id, status } });
    return { kind: 'joined' as const, status };
  });
  if (outcome.kind === 'unavailable') return reply.code(404).send({ error: 'Group not found or invite required.' });
  if (outcome.kind === 'exists') return reply.code(409).send({ error: 'Membership request already exists.', status: outcome.status });
  if (outcome.kind === 'full') return reply.code(409).send({ error: 'Group has reached its member limit.' });
  return reply.code(outcome.status === 'PENDING' ? 202 : 200).send({ joined: true, status: outcome.status });
});
app.post('/api/groups/:id/invitations', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const userId = String((req.body as any)?.userId || '');
  if (!userId || userId === req.user!.id) return reply.code(400).send({ error: 'Choose another user to invite.' });
  if (!await prisma.user.findUnique({ where: { id: userId }, select: { id: true } })) return reply.code(404).send({ error: 'User not found.' });
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE id = ${id} FOR UPDATE`;
    const group = await tx.socialGroup.findUnique({ where: { id } });
    const actor = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
    if (!group || (group.ownerId !== req.user!.id && !(actor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(actor.role)))) return { kind: 'forbidden' as const };
    const existing = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId } } });
    if (existing) return { kind: 'exists' as const, status: existing.status };
    const invitation = await tx.groupMember.create({ data: { groupId: id, userId, status: 'INVITED', role: 'MEMBER' } });
    return { kind: 'invited' as const, status: invitation.status };
  });
  if (outcome.kind === 'forbidden') return reply.code(403).send({ error: 'Only active group owners or moderators can invite members.' });
  if (outcome.kind === 'exists') return reply.code(409).send({ error: 'This user already has a membership or invitation.', status: outcome.status });
  return reply.code(201).send({ invited: true, status: outcome.status });
});
app.post('/api/groups/:id/invitations/respond', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id), accept = (req.body as any)?.accept === true;
  if (!accept) {
    const declined = await prisma.groupMember.deleteMany({ where: { groupId: id, userId: req.user!.id, status: 'INVITED' } });
    return declined.count ? { accepted: false, declined: true } : reply.code(404).send({ error: 'Invitation not found or already handled.' });
  }
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE id = ${id} FOR UPDATE`;
    const group = await tx.socialGroup.findUnique({ where: { id } });
    if (!group) return { kind: 'missing' as const };
    const activeCount = await tx.groupMember.count({ where: { groupId: id, status: 'ACTIVE' } });
    if (activeCount >= group.maxMembers) return { kind: 'full' as const };
    const result = await tx.groupMember.updateMany({ where: { groupId: id, userId: req.user!.id, status: 'INVITED' }, data: { status: 'ACTIVE', joinedAt: new Date() } });
    return result.count ? { kind: 'accepted' as const } : { kind: 'handled' as const };
  });
  if (outcome.kind === 'missing') return reply.code(404).send({ error: 'Group not found.' });
  if (outcome.kind === 'full') return reply.code(409).send({ error: 'Group has reached its member limit.' });
  if (outcome.kind === 'handled') return reply.code(409).send({ error: 'Invitation has already been handled.' });
  return { accepted: true, status: 'ACTIVE' };
});
app.post('/api/groups/:id/members/:userId/approve', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id), userId = String((req.params as any).userId);
  const group = await prisma.socialGroup.findUnique({ where: { id } });
  const actor = await prisma.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
  if (!group || (group.ownerId !== req.user!.id && !(actor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(actor.role)))) return reply.code(403).send({ error: 'Only active group owners or moderators can approve members.' });
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE id = ${id} FOR UPDATE`;
    const current = await tx.socialGroup.findUnique({ where: { id } });
    if (!current) return 'missing' as const;
    const currentActor = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
    if (current.ownerId !== req.user!.id && !(currentActor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(currentActor.role))) return 'forbidden' as const;
    const count = await tx.groupMember.count({ where: { groupId: id, status: 'ACTIVE' } });
    if (count >= current.maxMembers) return 'full' as const;
    const result = await tx.groupMember.updateMany({ where: { groupId: id, userId, status: 'PENDING' }, data: { status: 'ACTIVE', joinedAt: new Date() } });
    return result.count ? 'approved' as const : 'not-pending' as const;
  });
  if (outcome === 'missing') return reply.code(404).send({ error: 'Group not found.' });
  if (outcome === 'forbidden') return reply.code(403).send({ error: 'Only active group owners or moderators can approve members.' });
  if (outcome === 'full') return reply.code(409).send({ error: 'Group has reached its member limit.' });
  return outcome === 'approved' ? { approved: true } : reply.code(404).send({ error: 'Pending membership not found.' });
});
app.post('/api/groups/:id/members/:userId/reject', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id), userId = String((req.params as any).userId);
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE id = ${id} FOR UPDATE`;
    const group = await tx.socialGroup.findUnique({ where: { id } });
    const actor = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
    if (!group) return 'forbidden' as const;
    if (group.ownerId !== req.user!.id && !(actor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(actor.role))) return 'forbidden' as const;
    const result = await tx.groupMember.deleteMany({ where: { groupId: id, userId, status: 'PENDING' } });
    return result.count ? 'rejected' as const : 'not-pending' as const;
  });
  if (outcome === 'forbidden') return reply.code(403).send({ error: 'Only active group owners or moderators can reject members.' });
  return outcome === 'rejected' ? { rejected: true } : reply.code(404).send({ error: 'Pending membership not found.' });
});
app.post('/api/groups/:id/transfer-ownership', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const userId = String((req.body as any)?.userId || '');
  if (!userId || userId === req.user!.id) return reply.code(400).send({ error: 'Choose another active group member as the new owner.' });
  const outcome = await prisma.$transaction(async tx => {
    // Acquire both account locks in deterministic order before the group lock.
    // Account deletion uses the same User-then-parent order, avoiding lock-order inversion.
    const lockIds = [req.user!.id, userId].sort();
    for (const lockId of lockIds) {
      const lockedUser = await tx.$queryRaw`SELECT id FROM User WHERE id = ${lockId} FOR UPDATE`;
      if ((!Array.isArray(lockedUser) || lockedUser.length === 0) && lockId === req.user!.id) return 'forbidden' as const;
      if ((!Array.isArray(lockedUser) || lockedUser.length === 0) && lockId === userId) return 'target-not-active' as const;
    }
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE id = ${id} FOR UPDATE`;
    const group = await tx.socialGroup.findUnique({ where: { id } });
    if (!group) return 'missing' as const;
    const actor = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
    if (group.ownerId !== req.user!.id || (actor && (actor.status !== 'ACTIVE' || actor.role !== 'OWNER'))) return 'forbidden' as const;
    const targetUser = await tx.$queryRaw`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
    if (!Array.isArray(targetUser) || targetUser.length === 0) return 'target-not-active' as const;
    const target = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId } } });
    if (!target || target.status !== 'ACTIVE') return 'target-not-active' as const;
    // Repair a missing legacy owner membership within the same transaction.
    await tx.groupMember.upsert({
      where: { groupId_userId: { groupId: id, userId: req.user!.id } },
      create: { groupId: id, userId: req.user!.id, role: 'OWNER', status: 'ACTIVE' },
      update: { role: 'OWNER', status: 'ACTIVE' }
    });
    await tx.groupMember.updateMany({ where: { groupId: id, userId: req.user!.id }, data: { role: 'MEMBER' } });
    await tx.groupMember.update({ where: { groupId_userId: { groupId: id, userId } }, data: { role: 'OWNER' } });
    await tx.socialGroup.update({ where: { id }, data: { ownerId: userId } });
    return 'transferred' as const;
  });
  if (outcome === 'missing') return reply.code(404).send({ error: 'Group not found.' });
  if (outcome === 'forbidden') return reply.code(403).send({ error: 'Only the current group owner can transfer ownership.' });
  if (outcome === 'target-not-active') return reply.code(400).send({ error: 'The new owner must already be an active group member.' });
  return { transferred: true, ownerId: userId };
});
app.post('/api/groups/:id/leave', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM SocialGroup WHERE id = ${id} FOR UPDATE`;
    const group = await tx.socialGroup.findUnique({ where: { id } });
    if (!group) return 'missing' as const;
    const member = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
    if (group.ownerId === req.user!.id || member?.role === 'OWNER') return 'owner' as const;
    const result = await tx.groupMember.deleteMany({ where: { groupId: id, userId: req.user!.id } });
    return result.count ? 'left' as const : 'not-member' as const;
  });
  if (outcome === 'missing' || outcome === 'not-member') return reply.code(404).send({ error: 'Group membership not found.' });
  if (outcome === 'owner') return reply.code(409).send({ error: 'Transfer group ownership before leaving.' });
  return { joined: false };
});
app.get('/api/groups/:id/messages', { preHandler: auth }, async (req, reply) => { const id = (req.params as any).id; const member = await prisma.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } }); if (!member || member.status !== 'ACTIVE') return reply.code(403).send({ error: 'An active group membership is required.' }); return { messages: await prisma.groupMessage.findMany({ where: { groupId: id }, orderBy: { createdAt: 'asc' }, take: 200 }) }; });
app.post('/api/groups/:id/messages', { preHandler: auth }, async (req, reply) => { const id = (req.params as any).id; const member = await prisma.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } }); if (!member || member.status !== 'ACTIVE') return reply.code(403).send({ error: 'An active group membership is required.' }); const body = String((req.body as any)?.body || '').trim(); if (!body || body.length > 4000) return reply.code(400).send({ error: 'Invalid message.' }); const m = await prisma.groupMessage.create({ data: { groupId: id, userId: req.user!.id, body } }); io.to(`group:${id}`).emit('group:message', m); return reply.code(201).send({ message: m }); });
app.get('/api/calls/ice-config', { preHandler: auth }, async (req, reply) => {
  const query = req.query as { roomId?: string; scope?: string; role?: string };
  if (!query.roomId || !/^[A-Za-z0-9_-]{1,128}$/.test(query.roomId) || !['conversation', 'group'].includes(query.scope || '')) {
    return reply.code(400).send({ error: 'A valid call room and scope are required.' });
  }
  const isMember = query.scope === 'conversation'
    ? await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: query.roomId, userId: req.user!.id } } })
    : await prisma.groupMember.findUnique({ where: { groupId_userId: { groupId: query.roomId, userId: req.user!.id } } });
  if (!isMember || (query.scope === 'group' && (isMember as any).status !== 'ACTIVE')) return reply.code(403).send({ error: 'An active membership is required to obtain call network credentials.' });
  try {
    const config = await createIceServersForClient({ clientIp: req.ip, roomId: query.roomId, clientId: req.user!.id, role: query.role === 'receiver' ? 'receiver' : 'initiator' });
    return config;
  } catch (error) {
    req.log.error({ err: error }, 'Could not obtain TURN credentials from configured provider.');
    return reply.code(502).send({ error: 'Could not obtain secure call network credentials. Please try again.' });
  }
});
app.post('/api/conversations/:id/calls', { preHandler: auth }, async (req, reply) => {
  const id = (req.params as any).id;
  const members = await prisma.conversationMember.findMany({ where: { conversationId: id }, select: { userId: true } });
  if (members.length !== 2 || !members.some(member => member.userId === req.user!.id)) return reply.code(403).send({ error: 'Only members of a one-to-one conversation can start this call.' });
  const callId = randomUUID();
  try {
    const config = await createIceServersForClient({ clientIp: req.ip, roomId: id, clientId: req.user!.id });
    return { roomId: id, callId, scope: 'conversation', ...config };
  } catch (error) {
    req.log.error({ err: error }, 'Could not obtain TURN credentials from configured provider.');
    return reply.code(502).send({ error: 'Could not obtain secure call network credentials. Please try again.' });
  }
});
app.post('/api/groups/:id/calls', { preHandler: auth }, async (req, reply) => {
  const id = (req.params as any).id;
  const member = await prisma.groupMember.findUnique({ where: { groupId_userId: { groupId: id, userId: req.user!.id } } });
  if (!member || member.status !== 'ACTIVE') return reply.code(403).send({ error: 'An active group membership is required to start or join a call.' });
  const callId = randomUUID();
  try {
    const config = await createIceServersForClient({ clientIp: req.ip, roomId: id, clientId: req.user!.id });
    return { roomId: id, callId, scope: 'group', ...config, maxParticipants: 12 };
  } catch (error) {
    req.log.error({ err: error }, 'Could not obtain TURN credentials from configured provider.');
    return reply.code(502).send({ error: 'Could not obtain secure call network credentials. Please try again.' });
  }
});

app.get('/api/communities/invitations', { preHandler: auth }, async (req) => ({ invitations: await prisma.community.findMany({
  where: { members: { some: { userId: req.user!.id, status: 'INVITED' } } },
  select: { id: true, name: true, description: true, category: true, visibility: true, createdAt: true }
}) }));
app.get('/api/communities', { preHandler: auth }, async (req) => ({ communities: await prisma.community.findMany({
  where: { OR: [{ visibility: 'PUBLIC' }, { ownerId: req.user!.id }, { members: { some: { userId: req.user!.id, status: 'ACTIVE' } } }] },
  include: { _count: { select: { members: { where: { status: 'ACTIVE' } } } }, members: { where: { userId: req.user!.id, status: 'ACTIVE' }, select: { status: true, role: true } } },
  orderBy: { name: 'asc' }
}) }));
app.post('/api/communities', { preHandler: auth }, async (req, reply) => {
  const body = req.body as any;
  const name = String(body?.name || '').trim();
  const joinPolicy = ['OPEN', 'APPROVAL', 'INVITE_ONLY'].includes(body?.joinPolicy) ? body.joinPolicy : 'OPEN';
  const visibility = ['PUBLIC', 'PRIVATE'].includes(body?.visibility) ? body.visibility : 'PUBLIC';
  const maxMembers = Number.isInteger(body?.maxMembers) ? Math.min(5000, Math.max(2, body.maxMembers)) : 500;
  if (!name || name.length > 100) return reply.code(400).send({ error: 'Community name is required.' });
  try {
    const community = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${req.user!.id} FOR UPDATE`;
      return tx.community.create({ data: {
        name, description: String(body?.description || '').slice(0, 1000),
        category: String(body?.category || 'GENERAL').slice(0, 40),
        purpose: String(body?.purpose || '').slice(0, 1000), rules: String(body?.rules || '').slice(0, 10000),
        joinPolicy, visibility, maxMembers, ownerId: req.user!.id,
        members: { create: { userId: req.user!.id, role: 'OWNER', status: 'ACTIVE', approvedAt: new Date() } }
      } });
    });
    return reply.code(201).send({ community });
  } catch { return reply.code(409).send({ error: 'A community with that name already exists.' }); }
});
app.post('/api/communities/:id/join', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Community WHERE id = ${id} FOR UPDATE`;
    const community = await tx.community.findUnique({ where: { id } });
    if (!community || community.joinPolicy === 'INVITE_ONLY' || community.visibility === 'PRIVATE') return { kind: 'unavailable' as const };
    if (community.ownerId === req.user!.id) return { kind: 'joined' as const, status: 'ACTIVE' };
    const existing = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId: req.user!.id } } });
    if (existing) return { kind: 'exists' as const, status: existing.status };
    const activeCount = await tx.communityMember.count({ where: { communityId: id, status: 'ACTIVE' } });
    if (activeCount >= community.maxMembers) return { kind: 'full' as const };
    const status = community.joinPolicy === 'APPROVAL' ? 'PENDING' : 'ACTIVE';
    await tx.communityMember.create({ data: { communityId: id, userId: req.user!.id, status, ...(status === 'ACTIVE' ? { approvedAt: new Date() } : {}) } });
    return { kind: 'joined' as const, status };
  });
  if (outcome.kind === 'unavailable') return reply.code(404).send({ error: 'Community not found or invitation required.' });
  if (outcome.kind === 'exists') return reply.code(409).send({ error: 'Membership request already exists.', status: outcome.status });
  if (outcome.kind === 'full') return reply.code(409).send({ error: 'Community has reached its member limit.' });
  return reply.code(outcome.status === 'PENDING' ? 202 : 200).send({ joined: true, status: outcome.status });
});
app.post('/api/communities/:id/invitations', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const userId = String((req.body as any)?.userId || '');
  if (!userId || userId === req.user!.id) return reply.code(400).send({ error: 'Choose another user to invite.' });
  if (!await prisma.user.findUnique({ where: { id: userId }, select: { id: true } })) return reply.code(404).send({ error: 'User not found.' });
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Community WHERE id = ${id} FOR UPDATE`;
    const community = await tx.community.findUnique({ where: { id } });
    const actor = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId: req.user!.id } } });
    if (!community || (community.ownerId !== req.user!.id && !(actor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(actor.role)))) return { kind: 'forbidden' as const };
    const existing = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId } } });
    if (existing) return { kind: 'exists' as const, status: existing.status };
    const invitation = await tx.communityMember.create({ data: { communityId: id, userId, status: 'INVITED', role: 'MEMBER' } });
    return { kind: 'invited' as const, status: invitation.status };
  });
  if (outcome.kind === 'forbidden') return reply.code(403).send({ error: 'Only active community owners or moderators can invite members.' });
  if (outcome.kind === 'exists') return reply.code(409).send({ error: 'This user already has a membership or invitation.', status: outcome.status });
  return reply.code(201).send({ invited: true, status: outcome.status });
});
app.post('/api/communities/:id/invitations/respond', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id), accept = (req.body as any)?.accept === true;
  if (!accept) {
    const declined = await prisma.communityMember.deleteMany({ where: { communityId: id, userId: req.user!.id, status: 'INVITED' } });
    return declined.count ? { accepted: false, declined: true } : reply.code(404).send({ error: 'Invitation not found or already handled.' });
  }
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Community WHERE id = ${id} FOR UPDATE`;
    const community = await tx.community.findUnique({ where: { id } });
    if (!community) return { kind: 'missing' as const };
    const activeCount = await tx.communityMember.count({ where: { communityId: id, status: 'ACTIVE' } });
    if (activeCount >= community.maxMembers) return { kind: 'full' as const };
    const result = await tx.communityMember.updateMany({ where: { communityId: id, userId: req.user!.id, status: 'INVITED' }, data: { status: 'ACTIVE', approvedAt: new Date() } });
    return result.count ? { kind: 'accepted' as const } : { kind: 'handled' as const };
  });
  if (outcome.kind === 'missing') return reply.code(404).send({ error: 'Community not found.' });
  if (outcome.kind === 'full') return reply.code(409).send({ error: 'Community has reached its member limit.' });
  if (outcome.kind === 'handled') return reply.code(409).send({ error: 'Invitation has already been handled.' });
  return { accepted: true, status: 'ACTIVE' };
});
app.post('/api/communities/:id/members/:userId/approve', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id), userId = String((req.params as any).userId);
  const community = await prisma.community.findUnique({ where: { id } });
  const actor = await prisma.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId: req.user!.id } } });
  if (!community || (community.ownerId !== req.user!.id && !(actor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(actor.role)))) return reply.code(403).send({ error: 'Only active community owners or moderators can approve members.' });
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Community WHERE id = ${id} FOR UPDATE`;
    const current = await tx.community.findUnique({ where: { id } });
    if (!current) return 'missing' as const;
    const currentActor = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId: req.user!.id } } });
    if (current.ownerId !== req.user!.id && !(currentActor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(currentActor.role))) return 'forbidden' as const;
    const count = await tx.communityMember.count({ where: { communityId: id, status: 'ACTIVE' } });
    if (count >= current.maxMembers) return 'full' as const;
    const result = await tx.communityMember.updateMany({ where: { communityId: id, userId, status: 'PENDING' }, data: { status: 'ACTIVE', approvedAt: new Date() } });
    return result.count ? 'approved' as const : 'not-pending' as const;
  });
  if (outcome === 'missing') return reply.code(404).send({ error: 'Community not found.' });
  if (outcome === 'forbidden') return reply.code(403).send({ error: 'Only active community owners or moderators can approve members.' });
  if (outcome === 'full') return reply.code(409).send({ error: 'Community has reached its member limit.' });
  return outcome === 'approved' ? { approved: true } : reply.code(404).send({ error: 'Pending membership not found.' });
});
app.post('/api/communities/:id/members/:userId/reject', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id), userId = String((req.params as any).userId);
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Community WHERE id = ${id} FOR UPDATE`;
    const community = await tx.community.findUnique({ where: { id } });
    const actor = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId: req.user!.id } } });
    if (!community) return 'forbidden' as const;
    if (community.ownerId !== req.user!.id && !(actor?.status === 'ACTIVE' && ['OWNER', 'MODERATOR'].includes(actor.role))) return 'forbidden' as const;
    const result = await tx.communityMember.deleteMany({ where: { communityId: id, userId, status: 'PENDING' } });
    return result.count ? 'rejected' as const : 'not-pending' as const;
  });
  if (outcome === 'forbidden') return reply.code(403).send({ error: 'Only active community owners or moderators can reject members.' });
  return outcome === 'rejected' ? { rejected: true } : reply.code(404).send({ error: 'Pending membership not found.' });
});
app.post('/api/communities/:id/assign-legacy-owner', { preHandler: auth }, async (req, reply) => {
  const admins = (process.env.COMMUNITY_GOVERNANCE_ADMIN_USER_IDS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!admins.includes(req.user!.id)) return reply.code(403).send({ error: 'Only a configured governance administrator can assign a legacy community owner.' });
  const id = String((req.params as any).id), userId = String((req.body as any)?.userId || '');
  if (!userId) return reply.code(400).send({ error: 'Choose the verified community owner account.' });
  const community = await prisma.community.findUnique({ where: { id } });
  if (!community) return reply.code(404).send({ error: 'Community not found.' });
  if (community.ownerId) return reply.code(409).send({ error: 'This community already has an owner.' });
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) return reply.code(404).send({ error: 'User not found.' });
  const assigned = await prisma.$transaction(async tx => {
    const claimed = await tx.community.updateMany({ where: { id, ownerId: null }, data: { ownerId: userId } });
    if (claimed.count !== 1) return false;
    await tx.communityMember.upsert({ where: { communityId_userId: { communityId: id, userId } }, create: { communityId: id, userId, role: 'OWNER', status: 'ACTIVE', approvedAt: new Date() }, update: { role: 'OWNER', status: 'ACTIVE', approvedAt: new Date() } });
    return true;
  });
  if (!assigned) return reply.code(409).send({ error: 'This community already has an owner.' });
  return { assigned: true, ownerId: userId };
});
app.post('/api/communities/:id/transfer-ownership', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const userId = String((req.body as any)?.userId || '');
  if (!userId || userId === req.user!.id) return reply.code(400).send({ error: 'Choose another active community member as the new owner.' });
  const outcome = await prisma.$transaction(async tx => {
    // Acquire both account locks in deterministic order before the community lock.
    // Account deletion uses the same User-then-parent order, avoiding lock-order inversion.
    const lockIds = [req.user!.id, userId].sort();
    for (const lockId of lockIds) {
      const lockedUser = await tx.$queryRaw`SELECT id FROM User WHERE id = ${lockId} FOR UPDATE`;
      if ((!Array.isArray(lockedUser) || lockedUser.length === 0) && lockId === req.user!.id) return 'forbidden' as const;
      if ((!Array.isArray(lockedUser) || lockedUser.length === 0) && lockId === userId) return 'target-not-active' as const;
    }
    await tx.$queryRaw`SELECT id FROM Community WHERE id = ${id} FOR UPDATE`;
    const community = await tx.community.findUnique({ where: { id } });
    if (!community) return 'missing' as const;
    const actor = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId: req.user!.id } } });
    if (community.ownerId !== req.user!.id || (actor && (actor.status !== 'ACTIVE' || actor.role !== 'OWNER'))) return 'forbidden' as const;
    const targetUser = await tx.$queryRaw`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
    if (!Array.isArray(targetUser) || targetUser.length === 0) return 'target-not-active' as const;
    const target = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId } } });
    if (!target || target.status !== 'ACTIVE') return 'target-not-active' as const;
    // Repair a missing legacy owner membership within the same transaction.
    await tx.communityMember.upsert({
      where: { communityId_userId: { communityId: id, userId: req.user!.id } },
      create: { communityId: id, userId: req.user!.id, role: 'OWNER', status: 'ACTIVE', approvedAt: new Date() },
      update: { role: 'OWNER', status: 'ACTIVE', approvedAt: new Date() }
    });
    await tx.communityMember.updateMany({ where: { communityId: id, userId: req.user!.id }, data: { role: 'MEMBER' } });
    await tx.communityMember.update({ where: { communityId_userId: { communityId: id, userId } }, data: { role: 'OWNER' } });
    await tx.community.update({ where: { id }, data: { ownerId: userId } });
    return 'transferred' as const;
  });
  if (outcome === 'missing') return reply.code(404).send({ error: 'Community not found.' });
  if (outcome === 'forbidden') return reply.code(403).send({ error: 'Only the current community owner can transfer ownership.' });
  if (outcome === 'target-not-active') return reply.code(400).send({ error: 'The new owner must already be an active community member.' });
  return { transferred: true, ownerId: userId };
});
app.post('/api/communities/:id/leave', { preHandler: auth }, async (req, reply) => {
  const id = String((req.params as any).id);
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM Community WHERE id = ${id} FOR UPDATE`;
    const community = await tx.community.findUnique({ where: { id } });
    if (!community) return 'missing' as const;
    const member = await tx.communityMember.findUnique({ where: { communityId_userId: { communityId: id, userId: req.user!.id } } });
    if (community.ownerId === req.user!.id || member?.role === 'OWNER') return 'owner' as const;
    const result = await tx.communityMember.deleteMany({ where: { communityId: id, userId: req.user!.id } });
    return result.count ? 'left' as const : 'not-member' as const;
  });
  if (outcome === 'missing' || outcome === 'not-member') return reply.code(404).send({ error: 'Community membership not found.' });
  if (outcome === 'owner') return reply.code(409).send({ error: 'Transfer community ownership before leaving.' });
  return { joined: false };
});
app.get('/api/challenges', { preHandler: auth }, async () => ({ challenges: await prisma.challenge.findMany({ include: { _count: { select: { entries: true } } }, orderBy: { startsAt: 'desc' } }) }));
app.post('/api/challenges/:id/join', { preHandler: auth }, async (req, reply) => { try { await prisma.challengeEntry.create({ data: { challengeId: (req.params as any).id, userId: req.user!.id } }); } catch { return reply.code(409).send({ error: 'Already joined or challenge unavailable.' }); } return { joined: true }; });
app.post('/api/fan-connect/questions', { preHandler: auth }, async (req, reply) => { const p = z.object({ creatorHandle: z.string().min(2).optional(), question: z.string().min(3).max(1000).optional(), text: z.string().min(3).max(1000).optional() }).refine(v => !!(v.question || v.text), 'Question is required.').safeParse(req.body); if (!p.success) return reply.code(400).send({ error: 'Invalid question.' }); const q = await prisma.fanQuestion.create({ data: { userId: req.user!.id, creatorHandle: (p.data.creatorHandle || req.user!.handle).replace(/^@/, ''), question: p.data.question || p.data.text! } }); return reply.code(201).send({ question: q }); });
app.post('/api/playlists', { preHandler: auth }, async (req, reply) => { const title = String((req.body as any)?.title || (req.body as any)?.name || '').trim(); const trackTitle = String((req.body as any)?.track || '').trim(); if (!title || title.length > 100) return reply.code(400).send({ error: 'Playlist title is required.' }); if (trackTitle.length > 200) return reply.code(400).send({ error: 'Track title must be 200 characters or fewer.' }); const playlist = await prisma.playlist.create({ data: { userId: req.user!.id, title, ...(trackTitle ? { tracks: { create: { title: trackTitle } } } : {}) }, include: { tracks: true } }); return reply.code(201).send({ playlist }); });
app.post('/api/playlists/:id/tracks', { preHandler: auth }, async (req, reply) => { const id = (req.params as any).id; const playlist = await prisma.playlist.findFirst({ where: { id, userId: req.user!.id } }); if (!playlist) return reply.code(404).send({ error: 'Playlist not found.' }); const title = String((req.body as any)?.title || '').trim(); if (!title || title.length > 200) return reply.code(400).send({ error: 'Track title is required.' }); const track = await prisma.playlistTrack.create({ data: { playlistId: id, title } }); return reply.code(201).send({ track }); });
app.post('/api/creator-tips', { preHandler: auth }, async (req, reply) => { const p = z.object({ creatorHandle: z.string(), amount: z.number().int().min(20000), currency: z.literal('EFK') }).safeParse(req.body); if (!p.success) return reply.code(400).send({ error: 'Tips must be at least 20,000 EFK.' }); const creator = await prisma.user.findUnique({ where: { handle: p.data.creatorHandle.replace(/^@/, '').toLowerCase() } }); if (!creator) return reply.code(404).send({ error: 'Creator not found.' }); const followers = await prisma.follow.count({ where: { followingId: creator.id } }); if (followers < 50000) return reply.code(403).send({ error: 'Creator tipping requires at least 50,000 followers.' }); return reply.code(501).send({ error: 'Creator meets the follower threshold. Connect and audit an EFK wallet/payment provider before tips can be charged.' }); });
app.post('/api/media/presign', { preHandler: auth }, async (req, reply) => {
  const p = z.object({ fileName: z.string().min(1).max(255), contentType: z.string().startsWith('video/').or(z.string().startsWith('image/')), size: z.number().int().positive().max(30 * 1024 * 1024) }).safeParse(req.body);
  if (!p.success) return reply.code(400).send({ error: 'Choose an image or video no larger than 30 MB.' });
  if (!process.env.S3_ACCESS_KEY || !process.env.S3_SECRET_KEY || !process.env.S3_BUCKET || !process.env.S3_PUBLIC_URL) return reply.code(503).send({ error: 'Cloud media storage is not configured. Set S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY and S3_PUBLIC_URL; set S3_ENDPOINT for S3-compatible providers.' });
  const safeName = p.data.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  const objectKey = `stories/${req.user!.id}/${Date.now()}-${randomBytes(8).toString('hex')}-${safeName}`;
  const asset = await prisma.mediaAsset.create({ data: { userId: req.user!.id, objectKey, contentType: p.data.contentType, size: p.data.size, status: 'pending' } });
  try {
    const command = new PutObjectCommand({ Bucket: mediaBucket, Key: objectKey, ContentType: p.data.contentType, ContentLength: p.data.size });
    const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 600 });
    return { assetId: asset.id, uploadUrl, publicUrl: `${process.env.S3_PUBLIC_URL!.replace(/\/$/, '')}/${objectKey}`, method: 'PUT', expiresIn: 600 };
  } catch (error) { await prisma.mediaAsset.delete({ where: { id: asset.id } }); req.log.error(error); return reply.code(503).send({ error: 'Could not create a secure media upload URL.' }); }
});
app.post('/api/media/:id/complete', { preHandler: auth }, async (req, reply) => {
  const id = (req.params as any).id;
  const asset = await prisma.mediaAsset.findFirst({ where: { id, userId: req.user!.id, status: 'pending' } });
  if (!asset) return reply.code(404).send({ error: 'Upload not found.' });
  const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
  try { const head = await s3.send(new HeadObjectCommand({ Bucket: mediaBucket, Key: asset.objectKey })); if (Number(head.ContentLength || 0) !== asset.size || head.ContentType !== asset.contentType) return reply.code(400).send({ error: 'Uploaded file validation failed.' }); }
  catch { return reply.code(400).send({ error: 'Uploaded file could not be verified in cloud storage.' }); }
  await prisma.mediaAsset.update({ where: { id }, data: { status: 'uploaded' } });
  const mediaUrl = `${(process.env.S3_PUBLIC_URL || '').replace(/\/$/, '')}/${asset.objectKey}`;
  return { ok: true, assetId: id, mediaUrl, publicUrl: mediaUrl };
});
app.post('/api/live/sessions', { preHandler: auth }, async (_req, reply) => reply.code(501).send({ error: 'Live streaming requires an RTMP/WebRTC ingest and distribution provider. The API integration point is reserved.' }));

const io = new SocketServer(app.server, { cors: { origin, credentials: true } });
io.adapter(createAdapter(socketPubClient, socketSubClient));
attachCallSignaling(io, prisma, limiterRedis);
io.use((socket, next) => { try { const token = socket.handshake.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(`${cookieName}=`))?.split('=').slice(1).join('='); if (!token) return next(new Error('unauthorized')); const user = jwt.verify(decodeURIComponent(token), secret) as SessionUser; socket.data.user = user; next(); } catch { next(new Error('unauthorized')); } });
io.on('connection', socket => { const user = socket.data.user as SessionUser; socket.join(`user:${user.id}`); socket.on('conversation:join', async (conversationId: string) => { const member = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: user.id } } }); if (member) socket.join(`conversation:${conversationId}`); }); socket.on('group:join', async (groupId: string) => { const member = await prisma.groupMember.findUnique({ where: { groupId_userId: { groupId, userId: user.id } } }); if (member?.status === 'ACTIVE') socket.join(`group:${groupId}`); }); });

app.setErrorHandler((error, _req, reply) => { app.log.error(error); reply.code(500).send({ error: process.env.NODE_ENV === 'production' ? 'An unexpected server error occurred.' : (error instanceof Error ? error.message : String(error)) }); });
try { await app.listen({ port, host: '0.0.0.0' }); app.log.info(`I-EFEKT API listening on ${port}`); }
catch (err) { app.log.error(err); process.exit(1); }
const shutdown = async () => { rankingEngine.close(); await limiterRedis.quit().catch(() => undefined); await prisma.$disconnect(); await app.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);