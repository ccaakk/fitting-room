import type { Db } from '../db.ts';
import { PetHttpError } from './http-error.ts';
import type { PetHttpContext } from './routes.ts';
import { createPetToken, listPetTokens, revokePetToken } from './tokens.ts';

export interface PetTokenPort {
  db: Db;
  userId: number;
  appOrigin?: string;
}

/** 托管网页端的个人令牌管理：仅在登录 Cookie 分支调用，依赖数据库。 */
export async function routePetTokens(ctx: PetHttpContext, port: PetTokenPort): Promise<void> {
  const method = ctx.method;
  if (ctx.path === '/api/pet-tokens') {
    if (method === 'GET') {
      ctx.sendJson(200, {
        tokens: listPetTokens(port.db, port.userId),
        serverUrl: port.appOrigin ?? '',
      });
      return;
    }
    if (method === 'POST') {
      const body = await ctx.readJsonObject();
      const created = createPetToken(port.db, port.userId, body.name);
      ctx.sendJson(200, {
        token: created.token,
        summary: created.summary,
        tokens: listPetTokens(port.db, port.userId),
        serverUrl: port.appOrigin ?? '',
      });
      return;
    }
    ctx.sendJson(405, { error: '不支持的请求方法' });
    return;
  }
  const match = /^\/api\/pet-tokens\/([^/]+)$/.exec(ctx.path);
  if (match && method === 'DELETE') {
    let id: string;
    try {
      id = decodeURIComponent(match[1]!);
    } catch {
      throw new PetHttpError('令牌不存在', 404);
    }
    if (!revokePetToken(port.db, port.userId, id)) throw new PetHttpError('令牌不存在或已撤销', 404);
    ctx.sendJson(200, { tokens: listPetTokens(port.db, port.userId) });
    return;
  }
  ctx.sendJson(405, { error: '不支持的请求方法' });
}