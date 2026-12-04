import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyJsonPatch, StateStore, type JsonPatchOperation } from '../src/state-store.ts';

describe('applyJsonPatch (RFC 6902)', () => {
  describe('JSON Pointer (RFC 6901) parsing & escaping', () => {
    it('handles escaped / (~1), ~ (~0), ~01 ordering, and empty-string keys', () => {
      const doc = { 'a/b': 1, 'm~n': 2, '~1': 3, '': 4 };
      assert.deepStrictEqual(
        applyJsonPatch(doc, [
          { op: 'test', path: '/a~1b', value: 1 },
          { op: 'test', path: '/m~0n', value: 2 },
          { op: 'test', path: '/~01', value: 3 },
          { op: 'test', path: '/', value: 4 },
          { op: 'replace', path: '/a~1b', value: 10 },
          { op: 'replace', path: '/~01', value: 30 },
          { op: 'replace', path: '/', value: 40 },
        ]),
        { 'a/b': 10, 'm~n': 2, '~1': 30, '': 40 },
      );
    });

    it('rejects malformed pointers and invalid tilde escapes', () => {
      assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: 'a', value: 1 }]), /Invalid JSON Pointer/);
      assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: '/a~2b', value: 1 }]), /Invalid JSON Pointer escape/);
      assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: '/a~', value: 1 }]), /Invalid JSON Pointer escape/);
    });
  });

  describe('prototype pollution & inherited property defenses', () => {
    const forbidden = ['__proto__', 'constructor', 'prototype'];

    for (const seg of forbidden) {
      it(`rejects "${seg}" across all operations`, () => {
        const doc = { a: { b: 1 } };
        assert.throws(() => applyJsonPatch(doc, [{ op: 'add', path: `/${seg}`, value: { polluted: true } }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'add', path: `/a/${seg}/polluted`, value: true }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'replace', path: `/${seg}`, value: 1 }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'remove', path: `/${seg}` }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'test', path: `/${seg}`, value: {} }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'copy', from: `/${seg}`, path: '/x' }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'copy', from: '/a', path: `/${seg}` }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'move', from: `/${seg}`, path: '/x' }]), /Forbidden/);
        assert.throws(() => applyJsonPatch(doc, [{ op: 'move', from: '/a', path: `/${seg}` }]), /Forbidden/);
        assert.strictEqual(({} as Record<string, unknown>).polluted, undefined);
      });
    }

    it('rejects prototype-chain pollution via /constructor/prototype', () => {
      assert.throws(
        () => applyJsonPatch({}, [{ op: 'add', path: '/constructor/prototype/polluted', value: 'yes' }]),
        /Forbidden/,
      );
      assert.strictEqual(({} as Record<string, unknown>).polluted, undefined);
    });

    it('does not treat inherited Object.prototype properties as existing keys', () => {
      const doc = { a: 1 };
      assert.throws(() => applyJsonPatch(doc, [{ op: 'test', path: '/toString', value: Object.prototype.toString }]), /does not exist/);
      assert.throws(() => applyJsonPatch(doc, [{ op: 'remove', path: '/toString' }]), /nonexistent/);
      assert.throws(() => applyJsonPatch(doc, [{ op: 'replace', path: '/valueOf', value: 42 }]), /nonexistent/);
      assert.throws(() => applyJsonPatch(doc, [{ op: 'copy', from: '/hasOwnProperty', path: '/x' }]), /does not exist/);
      assert.throws(() => applyJsonPatch(doc, [{ op: 'move', from: '/toString', path: '/x' }]), /nonexistent/);
      assert.throws(() => applyJsonPatch(doc, [{ op: 'add', path: '/toString/x', value: 1 }]), /does not exist/);
    });
  });

  describe('array index validation & bounds', () => {
    it('supports valid add indices including 0, middle, length, and "-"', () => {
      assert.deepStrictEqual(
        applyJsonPatch({ arr: ['a', 'c'] }, [
          { op: 'add', path: '/arr/1', value: 'b' },
          { op: 'add', path: '/arr/3', value: 'd' },
          { op: 'add', path: '/arr/-', value: 'e' },
          { op: 'add', path: '/arr/0', value: 'z' },
        ]),
        { arr: ['z', 'a', 'b', 'c', 'd', 'e'] },
      );
    });

    it('rejects leading-zero, negative, non-numeric, whitespace, and float indices', () => {
      const badIndices = ['00', '01', '-1', 'foo', '', ' 0 ', '1.5', '+1', '1e1', 'NaN'];
      for (const idx of badIndices) {
        assert.throws(() => applyJsonPatch([10, 20], [{ op: 'add', path: `/${idx}`, value: 99 }]), /Invalid array index/);
        assert.throws(() => applyJsonPatch([10, 20], [{ op: 'replace', path: `/${idx}`, value: 99 }]), /Invalid array index/);
        assert.throws(() => applyJsonPatch([10, 20], [{ op: 'remove', path: `/${idx}` }]), /Invalid array index/);
        assert.throws(() => applyJsonPatch([10, 20], [{ op: 'test', path: `/${idx}`, value: 10 }]), /Invalid array index/);
        assert.throws(() => applyJsonPatch([[1]], [{ op: 'replace', path: `/${idx}/0`, value: 2 }]), /Invalid array index/);
      }
    });

    it('rejects out-of-bounds indices across all operations', () => {
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'add', path: '/3', value: 3 }]), /out of bounds/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'replace', path: '/2', value: 3 }]), /out of bounds/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'remove', path: '/2' }]), /out of bounds/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'test', path: '/2', value: undefined }]), /requires a "value"|out of bounds/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'test', path: '/2', value: null }]), /out of bounds/);
      assert.throws(() => applyJsonPatch([], [{ op: 'remove', path: '/0' }]), /out of bounds/);
      assert.throws(() => applyJsonPatch([], [{ op: 'replace', path: '/0', value: 1 }]), /out of bounds/);
      assert.throws(() => applyJsonPatch([[1]], [{ op: 'add', path: '/1/0', value: 2 }]), /out of bounds/);
    });

    it('rejects "-" for remove, replace, test, copy/move from, and intermediate navigation', () => {
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'remove', path: '/-' }]), /"-"/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'replace', path: '/-', value: 3 }]), /"-"/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'test', path: '/-', value: 2 }]), /"-"/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'copy', from: '/-', path: '/0' }]), /"-"/);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'move', from: '/-', path: '/0' }]), /"-"/);
      assert.throws(() => applyJsonPatch([[1]], [{ op: 'add', path: '/-/0', value: 2 }]), /"-"/);
    });
  });

  describe('add, remove, replace edge cases', () => {
    it('replaces root document via add or replace on ""', () => {
      assert.deepStrictEqual(applyJsonPatch({ a: 1 }, [{ op: 'add', path: '', value: [1, 2] }]), [1, 2]);
      assert.deepStrictEqual(applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '', value: null }]), null);
      assert.strictEqual(applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '', value: 'hello' }]), 'hello');
    });

    it('rejects removing root document or nonexistent object keys', () => {
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '' }]), /root/);
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '/missing' }]), /nonexistent/);
    });

    it('rejects replacing nonexistent object keys', () => {
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/missing', value: 2 }]), /nonexistent/);
    });

    it('rejects navigating through or writing into primitive parents', () => {
      assert.throws(() => applyJsonPatch(42, [{ op: 'add', path: '/a', value: 1 }]), /not an object\/array/);
      assert.throws(() => applyJsonPatch(null, [{ op: 'add', path: '/a', value: 1 }]), /not an object\/array/);
      assert.throws(() => applyJsonPatch({ a: 'str' }, [{ op: 'add', path: '/a/b', value: 1 }]), /not an object\/array/);
      assert.throws(() => applyJsonPatch({ a: null }, [{ op: 'add', path: '/a/b', value: 1 }]), /not an object\/array/);
    });

    it('rejects missing value on add/replace/test and unknown op', () => {
      assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: '/a' }]), /requires a "value"/);
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/a' }]), /requires a "value"/);
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'test', path: '/a' }]), /requires a "value"/);
      assert.throws(() => applyJsonPatch({}, [{ op: 'bogus' as 'add', path: '/a' }]), /Unknown JSON Patch op/);
    });

    it('clones added values so subsequent ops do not mutate caller patch objects', () => {
      const addedVal = { nested: 1 };
      const ops: JsonPatchOperation[] = [
        { op: 'add', path: '/x', value: addedVal },
        { op: 'replace', path: '/x/nested', value: 2 },
      ];
      assert.deepStrictEqual(applyJsonPatch({}, ops), { x: { nested: 2 } });
      assert.deepStrictEqual(addedVal, { nested: 1 });
    });
  });

  describe('move & copy edge cases', () => {
    it('moves values between objects, within arrays, and into root', () => {
      assert.deepStrictEqual(
        applyJsonPatch({ a: { b: 1 }, c: 2 }, [{ op: 'move', from: '/a/b', path: '/d' }]),
        { a: {}, c: 2, d: 1 },
      );
      assert.deepStrictEqual(
        applyJsonPatch(['a', 'b', 'c'], [{ op: 'move', from: '/0', path: '/2' }]),
        ['b', 'c', 'a'],
      );
      assert.deepStrictEqual(
        applyJsonPatch({ a: { keep: true } }, [{ op: 'move', from: '/a', path: '' }]),
        { keep: true },
      );
    });

    it('allows moving to sibling with shared string prefix (/a -> /ab) and self-move (/a -> /a, "" -> "")', () => {
      assert.deepStrictEqual(
        applyJsonPatch({ a: 1 }, [{ op: 'move', from: '/a', path: '/ab' }]),
        { ab: 1 },
      );
      assert.deepStrictEqual(
        applyJsonPatch({ a: 1 }, [{ op: 'move', from: '/a', path: '/a' }]),
        { a: 1 },
      );
      assert.deepStrictEqual(
        applyJsonPatch({ a: 1 }, [{ op: 'move', from: '', path: '' }]),
        { a: 1 },
      );
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'move', from: '/missing', path: '/missing' }]), /does not exist/);
    });

    it('rejects moving a path into its own subtree (RFC 6902 §4.4)', () => {
      assert.throws(
        () => applyJsonPatch({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '/a/b' }]),
        /own subtree/,
      );
      assert.throws(
        () => applyJsonPatch({ a: 1 }, [{ op: 'move', from: '', path: '/a' }]),
        /own subtree/,
      );
    });

    it('rejects missing or nonexistent "from" on move and copy', () => {
      assert.throws(() => applyJsonPatch({}, [{ op: 'move', path: '/a' }]), /requires a string "from"/);
      assert.throws(() => applyJsonPatch({}, [{ op: 'copy', path: '/a' }]), /requires a string "from"/);
      assert.throws(() => applyJsonPatch({}, [{ op: 'move', from: '/missing', path: '/a' }]), /nonexistent/);
      assert.throws(() => applyJsonPatch({}, [{ op: 'copy', from: '/missing', path: '/a' }]), /does not exist/);
    });

    it('deep-copies values so later mutations do not alias source', () => {
      assert.deepStrictEqual(
        applyJsonPatch({ a: { x: [1, 2] } }, [
          { op: 'copy', from: '/a', path: '/b' },
          { op: 'add', path: '/b/x/-', value: 3 },
        ]),
        { a: { x: [1, 2] }, b: { x: [1, 2, 3] } },
      );
    });
  });

  describe('test operation (RFC 6902 §4.6 semantic equality)', () => {
    it('compares objects deeply regardless of key order', () => {
      const doc = { obj: { a: 1, b: { c: 2, d: [true, { x: 'hi', y: null }] } } };
      const reordered = { b: { d: [true, { y: null, x: 'hi' }], c: 2 }, a: 1 };
      assert.deepStrictEqual(
        applyJsonPatch(doc, [{ op: 'test', path: '/obj', value: reordered }]),
        doc,
      );
    });

    it('enforces array order, type distinctions, and root test', () => {
      assert.deepStrictEqual(applyJsonPatch(0, [{ op: 'test', path: '', value: -0 }]), 0);
      assert.throws(() => applyJsonPatch([1, 2], [{ op: 'test', path: '', value: [2, 1] }]), /test failed/);
      assert.throws(() => applyJsonPatch([], [{ op: 'test', path: '', value: {} }]), /test failed/);
      assert.throws(() => applyJsonPatch(null, [{ op: 'test', path: '', value: {} }]), /test failed/);
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'test', path: '/a', value: '1' }]), /test failed/);
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'test', path: '/a', value: 2 }]), /test failed/);
      assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'test', path: '/missing', value: null }]), /does not exist/);
    });
  });

  describe('atomicity & immutability', () => {
    it('leaves the original document untouched on both success and mid-patch failure', () => {
      const original = { count: 1, items: ['a'] };
      const snapshot = structuredClone(original);
      const next = applyJsonPatch(original, [
        { op: 'replace', path: '/count', value: 2 },
        { op: 'add', path: '/items/-', value: 'b' },
      ]);
      assert.deepStrictEqual(original, snapshot);
      assert.deepStrictEqual(next, { count: 2, items: ['a', 'b'] });

      assert.throws(() =>
        applyJsonPatch(original, [
          { op: 'replace', path: '/count', value: 99 },
          { op: 'test', path: '/count', value: 1 },
        ]),
      );
      assert.deepStrictEqual(original, snapshot);
    });
  });
});

describe('StateStore checkpoint tree & persistence', () => {
  it('records full checkpoints, patches, branching patches, rollback, and persists to disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpl-state-store-'));
    const file = join(dir, 'state.json');
    try {
      const store = new StateStore(file, () => '2026-01-01T00:00:00Z');
      store.registerFeatureSet('fs.host', { hostState: true, rollback: true });
      store.registerFeatureSet('fs.server', { hostState: false, rollback: true });

      store.recordCheckpoint('fs.host', { checkpoint: 'c1', data: { x: 1, items: ['a'] } });
      store.recordCheckpoint('fs.host', {
        checkpoint: 'c2',
        parent: 'c1',
        patch: [
          { op: 'replace', path: '/x', value: 2 },
          { op: 'add', path: '/items/-', value: 'b' },
        ],
      });
      assert.deepStrictEqual(store.get('fs.host'), { checkpoint: 'c2', data: { x: 2, items: ['a', 'b'] } });
      assert.deepStrictEqual(store.injectionFor('fs.host'), { state: { x: 2, items: ['a', 'b'] } });

      // Branch off c1 (not c2): patch must apply against c1's state, matching reconstruct/rollback.
      store.recordCheckpoint('fs.host', {
        checkpoint: 'c3',
        parent: 'c1',
        patch: [{ op: 'add', path: '/branch', value: true }],
      });
      assert.deepStrictEqual(store.get('fs.host'), { checkpoint: 'c3', data: { x: 1, items: ['a'], branch: true } });

      // Rollback to c2 and back to c3
      assert.deepStrictEqual(store.rollback('fs.host', 'c2'), { success: true, data: { x: 2, items: ['a', 'b'] } });
      assert.deepStrictEqual(store.rollback('fs.host', 'c3'), { success: true, data: { x: 1, items: ['a'], branch: true } });
      assert.strictEqual(store.rollback('fs.host', 'nope').success, false);
      assert.strictEqual(store.rollback('unknown', 'c1').success, false);

      // Server-managed set injects opaque checkpoint id
      store.recordCheckpoint('fs.server', { checkpoint: 's1' });
      assert.deepStrictEqual(store.injectionFor('fs.server'), { checkpoint: 's1' });
      assert.deepStrictEqual(store.get('fs.server'), { checkpoint: 's1', data: null });

      // Reload from disk reconstructs identical state
      const reloaded = new StateStore(file, () => '2026-01-01T00:00:00Z');
      assert.deepStrictEqual(reloaded.get('fs.host'), { checkpoint: 'c3', data: { x: 1, items: ['a'], branch: true } });
      assert.deepStrictEqual(reloaded.get('fs.server'), { checkpoint: 's1', data: null });

      reloaded.clear('fs.host');
      assert.deepStrictEqual(reloaded.get('fs.host'), { checkpoint: null, data: null });
      assert.deepStrictEqual(reloaded.get('fs.server'), { checkpoint: 's1', data: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards against cyclic parent chains when reconstructing persisted checkpoints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpl-state-cycle-'));
    const file = join(dir, 'cycle.json');
    try {
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          featureSets: {
            'fs.cyclic': {
              hostState: true,
              rollback: true,
              current: 'a',
              nodes: {
                a: { parent: 'b', children: ['b'], patch: [{ op: 'add', path: '/a', value: 1 }], at: '2026-01-01T00:00:00Z' },
                b: { parent: 'a', children: ['a'], patch: [{ op: 'add', path: '/b', value: 2 }], at: '2026-01-01T00:00:00Z' },
              },
            },
          },
        }),
      );
      const store = new StateStore(file);
      assert.deepStrictEqual(store.get('fs.cyclic'), { checkpoint: 'a', data: { b: 2, a: 1 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
