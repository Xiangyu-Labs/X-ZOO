/**
 * Turns `allRoutes` into an OpenAPI 3.1 document.
 *
 * The document is generated, gitignored and rebuilt by `pnpm gen`; the merge
 * gate diffs it rather than reviewing it by hand. Two surfaces share one
 * document — they are tagged and their paths never collide.
 */
import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorRegistry } from '../../src/errors.gen';
import { errorBody } from '../../src/_conventions/errors';
import { surfaceOf, type AnyRouteDef } from '../../src/_conventions/route';

/** `/admin-api/roles/:id/permissions` -> `/admin-api/roles/{id}/permissions` */
export function toOpenApiPath(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function statusesFor(route: AnyRouteDef): number[] {
  const codes = new Set<number>();
  for (const code of route.errors ?? []) {
    const spec = errorRegistry[code];
    if (!spec) throw new Error(`${route.id}: unknown error code ${code}`);
    codes.add(spec.status);
  }
  if (route.body) codes.add(413);
  codes.add(422); // every route validates its input
  if (
    route.auth !== 'public' &&
    route.auth !== 'webhook' &&
    route.auth !== 'admin-optional' &&
    route.auth !== 'user-optional'
  ) {
    codes.add(401);
  }
  if (route.permission) codes.add(403);
  codes.add(500);
  return [...codes].sort((a, b) => a - b);
}

const cacheHeaders = {
  ETag: { schema: { type: 'string' } },
  'X-Server-Time': { schema: { type: 'string', format: 'date-time' } },
};

function requestBody(route: AnyRouteDef) {
  if (route.filePart)
    return {
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object' as const,
            required: [route.filePart],
            properties: { [route.filePart]: { type: 'string' as const, format: 'binary' } },
          },
        },
      },
    };
  if (route.rawBody)
    return {
      required: true,
      content: {
        [route.rawBody]: {
          schema:
            route.rawBody === 'text/xml'
              ? { type: 'string' as const }
              : { type: 'object' as const, additionalProperties: true },
        },
      },
    };
  if (route.body)
    return {
      required: !route.body.safeParse(undefined).success,
      content: { 'application/json': { schema: route.body } },
    };
  return undefined;
}

export function buildDocument(routes: readonly AnyRouteDef[]) {
  const registry = new OpenAPIRegistry();

  const adminSession = registry.registerComponent('securitySchemes', 'adminSession', {
    type: 'apiKey',
    in: 'cookie',
    name: 'admin_session',
  });
  const adminBearer = registry.registerComponent('securitySchemes', 'adminBearer', {
    type: 'http',
    scheme: 'bearer',
  });
  const userBearer = registry.registerComponent('securitySchemes', 'userBearer', {
    type: 'http',
    scheme: 'bearer',
  });

  for (const route of routes) {
    const security: Record<string, string[]>[] = [];
    if (route.auth === 'admin' || route.auth === 'admin-optional') {
      security.push({ [adminSession.name]: [] });
      if (route.auth === 'admin' && !route.consoleOnly) security.push({ [adminBearer.name]: [] });
    }
    if (route.auth === 'user' || route.auth === 'user-optional')
      security.push({ [userBearer.name]: [] });
    if (route.auth.endsWith('-optional')) security.push({});

    const status = route.status ?? 200;
    const responses: Record<string, unknown> = {
      [status]:
        status === 204
          ? { description: '无内容' }
          : {
              description: route.summary,
              content: { [route.replyMedia ?? 'application/json']: { schema: route.response } },
              ...(route.conditionalGet ? { headers: cacheHeaders } : {}),
            },
    };
    if (route.conditionalGet)
      responses['304'] = { description: '内容未变化', headers: cacheHeaders };
    if (route.replyMedia) {
      for (const code of route.method === 'POST' ? [403, 413, 503] : [403, 503])
        responses[code] = {
          description: '回调错误',
          content: {
            [code === 413 ? 'text/plain' : route.replyMedia]: { schema: { type: 'string' } },
          },
        };
    } else {
      for (const errStatus of statusesFor(route)) {
        responses[errStatus] = {
          description: '错误',
          content: { 'application/json': { schema: errorBody } },
        };
      }
    }
    const body = requestBody(route);

    registry.registerPath({
      operationId: route.id,
      method: route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete',
      path: toOpenApiPath(route.path),
      summary: route.summary,
      description: [
        `surface: ${surfaceOf(route.path)}`,
        `auth: ${route.auth}`,
        route.permission ? `permission: \`${route.permission}\`` : undefined,
        route.errors?.length ? `errors: ${route.errors.join(', ')}` : undefined,
      ]
        .filter(Boolean)
        .join('\n\n'),
      tags: [...route.tags],
      security,
      request: {
        ...(route.params ? { params: route.params as z.ZodObject } : {}),
        ...(route.query ? { query: route.query as z.ZodObject } : {}),
        ...(body ? { body } : {}),
        ...(route.conditionalGet
          ? {
              headers: z.object({ 'If-None-Match': z.string().optional() }),
            }
          : {}),
      },
      responses: responses as never,
    });
  }

  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'X-ZOO 商城 API',
      version: '1.0.0',
      description:
        '由 packages/contracts 的 defineRoute 生成，`/admin-api/*` 为后台、`/api/v1/*` 为商城端。',
    },
    servers: [{ url: '/' }],
  });
}
