import { randomInt, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { isCarId, isDifficulty, type AppConfig } from '../config.js';
import { conflict, unauthorized, badRequest } from '../lib/errors.js';
import type { CacheStore, DataStore } from '../store/interfaces.js';
import { toPublicPlayer, type AuthTokenPayload, type PlayerPreferences, type PlayerRecord, type PublicPlayer } from '../domain/types.js';

export interface AuthResult {
  token: string;
  tokenType: 'Bearer';
  expiresIn: number;
  player: PublicPlayer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeNickname(raw: unknown, fallback?: string): string {
  const source = raw === undefined || raw === null || raw === '' ? fallback : raw;
  if (typeof source !== 'string') throw badRequest('昵称必须是字符串');
  const nickname = source.trim().replace(/\s+/g, ' ');
  const length = Array.from(nickname).length;
  if (length < 2 || length > 16) throw badRequest('昵称长度需在 2–16 个字符之间');
  if (/[\u0000-\u001f\u007f<>]/.test(nickname)) throw badRequest('昵称包含不支持的字符');
  return nickname;
}

export class AuthService {
  constructor(
    private readonly store: DataStore,
    private readonly cache: CacheStore,
    private readonly config: AppConfig,
  ) {}

  private issue(player: PlayerRecord): AuthResult {
    const payload: AuthTokenPayload = {
      sub: player.id,
      kind: player.kind,
      jti: randomUUID(),
    };
    const token = jwt.sign(payload, this.config.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: this.config.jwtTtlSeconds,
      issuer: 'vesper-api',
      audience: 'vesper-game',
    });
    return {
      token,
      tokenType: 'Bearer',
      expiresIn: this.config.jwtTtlSeconds,
      player: toPublicPlayer(player),
    };
  }

  /** 免注册游客车手：为每个浏览器设备创建独立档案，可后续修改昵称。 */
  async guest(body: unknown): Promise<AuthResult> {
    const input = isRecord(body) ? body : {};
    const fallback = `车手${randomInt(1000, 10000)}`;
    const nickname = normalizeNickname(input.nickname, fallback);
    const player = await this.store.createPlayer({
      id: randomUUID(), kind: 'guest', username: null, passwordHash: null, nickname, createdAt: new Date(this.config.clock()),
    });
    return this.issue(player);
  }

  async register(body: unknown): Promise<AuthResult> {
    if (!isRecord(body)) throw badRequest('请求体格式不正确');
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[a-z0-9_]{3,20}$/.test(username)) throw badRequest('用户名需为 3–20 位小写字母、数字或下划线');
    if (password.length < 8 || password.length > 72) throw badRequest('密码长度需为 8–72 位');
    const nickname = normalizeNickname(body.nickname, username);
    const existing = await this.store.findPlayerByUsername(username);
    if (existing) throw conflict('USERNAME_TAKEN', '该用户名已被注册');
    const passwordHash = await bcrypt.hash(password, this.config.bcryptRounds);
    try {
      const player = await this.store.createPlayer({
        id: randomUUID(), kind: 'registered', username, passwordHash, nickname, createdAt: new Date(this.config.clock()),
      });
      return this.issue(player);
    } catch (err) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict('USERNAME_TAKEN', '该用户名已被注册');
      throw err;
    }
  }

  async login(body: unknown): Promise<AuthResult> {
    if (!isRecord(body)) throw badRequest('请求体格式不正确');
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password) throw badRequest('请输入用户名和密码');
    const player = await this.store.findPlayerByUsername(username);
    if (!player || !player.passwordHash || !(await bcrypt.compare(password, player.passwordHash))) {
      throw unauthorized('用户名或密码错误');
    }
    return this.issue(player);
  }

  /** 把当前游客升级为正式账号：保留同一车手 ID、金币、战绩、个人最佳与最近比赛。 */
  async upgradeGuest(player: PlayerRecord, body: unknown): Promise<AuthResult> {
    if (player.kind !== 'guest') throw conflict('ALREADY_REGISTERED', '当前账号已经是正式账号');
    if (!isRecord(body)) throw badRequest('请求体格式不正确');
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[a-z0-9_]{3,20}$/.test(username)) throw badRequest('用户名需为 3–20 位小写字母、数字或下划线');
    if (password.length < 8 || password.length > 72) throw badRequest('密码长度需为 8–72 位');
    const existing = await this.store.findPlayerByUsername(username);
    if (existing && existing.id !== player.id) throw conflict('USERNAME_TAKEN', '该用户名已被注册');
    const nickname = normalizeNickname(body.nickname, player.nickname);
    const passwordHash = await bcrypt.hash(password, this.config.bcryptRounds);
    try {
      const updated = await this.store.upgradeGuest(player.id, { username, passwordHash, nickname, now: new Date(this.config.clock()) });
      if (!updated) throw conflict('UPGRADE_FAILED', '账号升级失败，请刷新后重试');
      return this.issue(updated);
    } catch (err) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict('USERNAME_TAKEN', '该用户名已被注册');
      throw err;
    }
  }

  /** 更新并持久化用户偏好（当前座驾、赛事难度、静音设置）。 */
  async updatePreferences(player: PlayerRecord, body: unknown): Promise<PlayerRecord> {
    if (!isRecord(body)) throw badRequest('请求体格式不正确');
    const next: PlayerPreferences = { ...player.preferences };
    let changed = false;
    if (body.selectedCar !== undefined) {
      if (!isCarId(body.selectedCar)) throw badRequest('selectedCar 不受支持');
      next.selectedCar = body.selectedCar; changed = true;
    }
    if (body.difficulty !== undefined) {
      if (!isDifficulty(body.difficulty)) throw badRequest('difficulty 不受支持');
      next.difficulty = body.difficulty; changed = true;
    }
    if (body.muted !== undefined) {
      if (typeof body.muted !== 'boolean') throw badRequest('muted 必须是布尔值');
      next.muted = body.muted; changed = true;
    }
    if (!changed) throw badRequest('没有可更新的偏好设置');
    const updated = await this.store.updatePreferences(player.id, next, new Date(this.config.clock()));
    if (!updated) throw unauthorized('车手档案不存在');
    return updated;
  }

  async verifyToken(token: string): Promise<{ player: PlayerRecord; payload: AuthTokenPayload }> {
    let decoded: string | jwt.JwtPayload;
    try {
      decoded = jwt.verify(token, this.config.jwtSecret, {
        algorithms: ['HS256'], issuer: 'vesper-api', audience: 'vesper-game',
      });
    } catch {
      throw unauthorized('登录状态已过期，请重新登录');
    }
    if (typeof decoded !== 'object' || !decoded || typeof decoded.sub !== 'string' || typeof decoded.jti !== 'string') {
      throw unauthorized('无效的登录凭证');
    }
    const revoked = await this.cache.get(`revoked:${decoded.jti}`);
    if (revoked) throw unauthorized('登录状态已注销，请重新登录');
    const player = await this.store.findPlayerById(decoded.sub);
    if (!player) throw unauthorized('车手档案不存在');
    return { player, payload: decoded as AuthTokenPayload };
  }

  async logout(payload: AuthTokenPayload): Promise<void> {
    const nowSeconds = Math.floor(this.config.clock() / 1000);
    const ttl = Math.max(1, (payload.exp ?? nowSeconds + 60) - nowSeconds);
    await this.cache.set(`revoked:${payload.jti}`, '1', ttl);
  }

  async rename(playerId: string, body: unknown): Promise<PlayerRecord> {
    if (!isRecord(body)) throw badRequest('请求体格式不正确');
    const nickname = normalizeNickname(body.nickname);
    const updated = await this.store.updateNickname(playerId, nickname, new Date(this.config.clock()));
    if (!updated) throw unauthorized('车手档案不存在');
    return updated;
  }
}
