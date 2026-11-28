import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapWithConcurrency } from '../concurrency';

describe('mapWithConcurrency', () => {
  it('returns results in input order regardless of completion order', async () => {
    const items = [30, 10, 20, 5];
    const results = await mapWithConcurrency(items, 4, async (ms) => {
      await new Promise(resolve => setTimeout(resolve, ms));
      return ms;
    });
    assert.deepEqual(results, items);
  });

  it('never exceeds the concurrency limit', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = Array.from({ length: 50 }, (_, i) => i);
    await mapWithConcurrency(items, 5, async (i) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight--;
      return i;
    });
    assert.ok(maxInFlight <= 5, `maxInFlight=${maxInFlight}`);
  });

  it('handles an empty array', async () => {
    const results = await mapWithConcurrency([], 5, async (x: number) => x);
    assert.deepEqual(results, []);
  });

  it('handles limit larger than item count', async () => {
    const results = await mapWithConcurrency([1, 2, 3], 100, async (x) => x * 2);
    assert.deepEqual(results, [2, 4, 6]);
  });

  it('propagates a rejection', async () => {
    await assert.rejects(
      mapWithConcurrency([1, 2, 3], 2, async (x) => {
        if (x === 2) throw new Error('boom');
        return x;
      }),
      /boom/
    );
  });
});
