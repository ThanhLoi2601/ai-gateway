import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDefaultGatewayConfig } from '../../src/config/schema.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-webui-static-tests-32+';

describe('Web UI static serving, SPA fallback & redirects', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];

  function setupApp(webDistDir: string) {
    const dbDir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-webui-db-'));
    tempDirs.push(dbDir);
    const dbPath = path.join(dbDir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);

    const logger = createLogger('error', () => {});
    return createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config: {
        env: {
          PORT: 8787,
          HOST: '127.0.0.1',
          LOG_LEVEL: 'error',
          DATABASE_PATH: dbPath,
          CONFIG_PATH: path.join(dbDir, 'missing.yaml'),
          ADMIN_MASTER_KEY: ADMIN_KEY,
        },
        gateway: createDefaultGatewayConfig(),
      },
      logger,
      webDistDir,
    });
  }

  function createMockWebDist(): string {
    const distDir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-webui-dist-'));
    tempDirs.push(distDir);
    mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body><div id="root">MOCK_UI_SPA</div></body></html>',
      'utf-8',
    );
    writeFileSync(
      path.join(distDir, 'assets', 'app.js'),
      'console.log("gateway-ui-bundle");',
      'utf-8',
    );
    writeFileSync(
      path.join(distDir, 'assets', 'style.css'),
      'body { background: #f7f8fa; }',
      'utf-8',
    );
    writeFileSync(
      path.join(distDir, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"></svg>',
      'utf-8',
    );
    writeFileSync(path.join(distDir, 'app-icon.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    return distDir;
  }

  afterEach(() => {
    while (openConns.length > 0) {
      openConns.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('redirects / and /ui to /ui/, serves assets & SPA fallbacks, blocks traversal, and keeps API routes intact', async () => {
    const distDir = createMockWebDist();
    const app = setupApp(distDir);

    const rootRes = await app.request('/');
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get('location')).toBe('/ui/');

    const uiNoSlash = await app.request('/ui');
    expect(uiNoSlash.status).toBe(302);
    expect(uiNoSlash.headers.get('location')).toBe('/ui/');

    const indexRes = await app.request('/ui/');
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('content-type')).toContain('text/html');
    expect(await indexRes.text()).toContain('MOCK_UI_SPA');

    // SPA client-side routes fallback cleanly to index.html
    for (const spaPath of ['/ui/providers', '/ui/logs', '/ui/playground', '/ui/keys']) {
      const res = await app.request(spaPath);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(await res.text()).toContain('MOCK_UI_SPA');
    }

    // Static JS and CSS assets return exact bytes and MIME types
    const jsRes = await app.request('/ui/assets/app.js');
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('javascript');
    expect(await jsRes.text()).toBe('console.log("gateway-ui-bundle");');

    const cssRes = await app.request('/ui/assets/style.css');
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');
    expect(await cssRes.text()).toBe('body { background: #f7f8fa; }');

    // Public branding assets (favicon.svg and app-icon.jpg) return 200 with exact MIME types
    const faviconRes = await app.request('/ui/favicon.svg');
    expect(faviconRes.status).toBe(200);
    expect(faviconRes.headers.get('content-type')).toContain('image/svg+xml');
    expect(await faviconRes.text()).toContain('<svg');

    const iconRes = await app.request('/ui/app-icon.jpg');
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get('content-type')).toContain('image/jpeg');

    // Missing assets under /ui/assets/* return 404 instead of SPA index.html
    for (const missingAsset of ['/ui/assets/missing.js', '/ui/assets/missing.css']) {
      const res = await app.request(missingAsset);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).not.toContain('text/html');
      expect(await res.text()).not.toContain('MOCK_UI_SPA');
    }

    // Traversal attempts must never escape web/dist
    const traversalEncoded = await app.request('/ui/..%2fpackage.json');
    expect(traversalEncoded.status).toBe(400);
    expect(await traversalEncoded.text()).not.toContain('unified-ai-provider');

    const traversalRaw = await app.request('/ui/../package.json');
    expect(traversalRaw.status).not.toBe(200);
    expect(await traversalRaw.text()).not.toContain('unified-ai-provider');

    // Core API routes remain completely unaffected
    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);

    const modelsRes = await app.request('/v1/models');
    expect(modelsRes.status).toBe(401);

    const adminMeRes = await app.request('/admin/auth/me');
    expect(adminMeRes.status).toBe(401);
  });

  it('starts and serves API routes cleanly when web/dist does not exist', async () => {
    const missingDir = path.join(tmpdir(), `ai-gateway-missing-dist-${Date.now()}`);
    const app = setupApp(missingDir);

    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);

    const rootRes = await app.request('/');
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get('location')).toBe('/ui/');

    const uiRes = await app.request('/ui/');
    expect(uiRes.status).toBe(404);

    const adminRes = await app.request('/admin/auth/me', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(adminRes.status).toBe(200);
  });
});
