import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearGlobalBypassAuditor,
  enterScope,
  getScopeContext,
  isScopeBypassed,
  registerGlobalBypassAuditor,
  requireTenantId,
  unsafeBypass,
  withScope,
  withTenant,
} from '../src/context.js';
import { BypassAuditError, MissingScopeContextError } from '../src/errors.js';
import type { BypassMeta } from '../src/types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('context (AsyncLocalStorage isolation)', () => {
  it('returns undefined and throws MissingScopeContextError outside any scope', () => {
    assert.equal(getScopeContext(), undefined);
    assert.equal(isScopeBypassed(), false);
    assert.throws(() => requireTenantId(), MissingScopeContextError);
  });

  it('rejects empty, whitespace, null, and undefined tenantIds', () => {
    for (const bad of ['', '   ', '\t\n', null, undefined, 123]) {
      assert.throws(
        () => withTenant(bad as unknown as string, () => 'never'),
        MissingScopeContextError
      );
    }
  });

  it('isolates synchronous and async execution inside withTenant and trims tenantId', async () => {
    const result = await withTenant('  org_alpha  ', async () => {
      assert.equal(requireTenantId(), 'org_alpha');
      await sleep(5);
      return requireTenantId();
    });
    assert.equal(result, 'org_alpha');
    assert.equal(getScopeContext(), undefined);
  });

  it('supports nested scopes and restores outer tenant on exit', async () => {
    await withScope(
      { tenantId: 'org_outer', secondaryTenantId: 'ws_1', actorId: 'usr_1', requestId: 'req_1' },
      async () => {
        assert.equal(getScopeContext()?.tenantId, 'org_outer');
        assert.equal(getScopeContext()?.secondaryTenantId, 'ws_1');
        assert.equal(getScopeContext()?.actorId, 'usr_1');
        assert.equal(getScopeContext()?.requestId, 'req_1');

        await withTenant('org_inner', async () => {
          await sleep(2);
          assert.equal(requireTenantId(), 'org_inner');
          assert.equal(getScopeContext()?.secondaryTenantId, undefined);
        });

        assert.equal(requireTenantId(), 'org_outer');
        assert.equal(getScopeContext()?.secondaryTenantId, 'ws_1');
      }
    );
  });

  it('enforces 1,000-way concurrent Promise.all isolation with zero context bleed', async () => {
    const tasks = Array.from({ length: 1000 }, (_, i) => {
      const tenantId = `tenant_${i}`;
      const delayA = i % 16;
      const delayB = (i * 7) % 16;

      return withTenant(tenantId, async () => {
        assert.equal(requireTenantId(), tenantId);
        await sleep(delayA);
        const mid = requireTenantId();
        assert.equal(mid, tenantId, `Mid-flight bleed detected for ${tenantId}: got ${mid}`);
        await sleep(delayB);
        const end = requireTenantId();
        assert.equal(end, tenantId, `Post-await bleed detected for ${tenantId}: got ${end}`);
        return end;
      });
    });

    const results = await Promise.all(tasks);
    assert.equal(results.length, 1000);
    for (let i = 0; i < 1000; i++) {
      assert.equal(results[i], `tenant_${i}`);
    }
    assert.equal(getScopeContext(), undefined);
  });

  it('rejects unsafeBypass with missing, empty, or short reason/actor', () => {
    assert.throws(
      () => unsafeBypass({ reason: '', actor: 'cron' }, () => true),
      BypassAuditError
    );
    assert.throws(
      () => unsafeBypass({ reason: '1234', actor: 'cron' }, () => true),
      BypassAuditError
    );
    assert.throws(
      () => unsafeBypass({ reason: '    ', actor: 'cron' }, () => true),
      BypassAuditError
    );
    assert.throws(
      () => unsafeBypass({ reason: 'valid billing reconciliation', actor: '   ' }, () => true),
      BypassAuditError
    );
  });

  it('invokes inline and global bypass auditors and scopes unsafeBypass strictly to callback extent', async () => {
    const inlineAudited: BypassMeta[] = [];
    const globalAudited: BypassMeta[] = [];

    registerGlobalBypassAuditor((m) => globalAudited.push(m));
    try {
      const out = await unsafeBypass(
        { reason: 'nightly invoice rollup', actor: 'cron:billing' },
        async () => {
          assert.equal(isScopeBypassed(), true);
          assert.equal(getScopeContext()?.bypass?.actor, 'cron:billing');
          assert.equal(getScopeContext()?.bypass?.reason, 'nightly invoice rollup');
          assert.throws(() => requireTenantId(), MissingScopeContextError);
          await sleep(3);
          return 'ok';
        },
        (meta) => inlineAudited.push(meta)
      );

      assert.equal(out, 'ok');
      assert.equal(inlineAudited.length, 1);
      assert.equal(globalAudited.length, 1);
      assert.equal(globalAudited[0]?.actor, 'cron:billing');
      assert.equal(isScopeBypassed(), false);
      assert.equal(getScopeContext(), undefined);
    } finally {
      clearGlobalBypassAuditor();
    }
  });

  it('enterScope binds context across subsequent async ticks inside an isolated async chain', async () => {
    const observed = await withTenant('org_placeholder', async () => {
      enterScope({ tenantId: 'org_entered', secondaryTenantId: 'ws_entered' });
      await sleep(2);
      return getScopeContext();
    });
    assert.equal(observed?.tenantId, 'org_entered');
    assert.equal(observed?.secondaryTenantId, 'ws_entered');
  });
});
