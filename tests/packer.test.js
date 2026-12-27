import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FramePacker, billboardOrder, blendKind, mergeMediums } from '../src/render/packer.js';
import { FLOATS_PER_INSTANCE, RIBBON_FLOATS_PER_VERT, batchOrder } from '../src/render/renderer.js';

// Minimal stand-in for a simulated layer: a list of particles as field maps.
function layer(particles) {
  return {
    count: particles.length,
    field: (name) => particles.some((p) => name in p),
    getAt: (i, name) => (particles[i][name] ?? [0]).slice(),
  };
}
const billboard = (over = {}) => ({
  kind: 'billboard', mode: 0, _kind: 0,
  positionField: 'Position', sizeField: 'Size', colorField: 'Color', rotationField: 'Rotation', textureIDField: 'TextureID',
  constantRadius: 0, axisScale: 0.1, aspect: 1, vflip: false, softAnim: false, drawOrder: 0, dissolve: 0, ...over,
});

test('maps materials to blend kinds', () => {
  assert.equal(blendKind('AlphaBlend'), 0);
  assert.equal(blendKind('Additive'), 1);
  assert.equal(blendKind('Additive_Soft'), 1);
  assert.equal(blendKind('AlphaBlend_Additive_Soft'), 4);
  assert.equal(blendKind('AlphaBlend_Additive_Soft', true), 2);
  assert.equal(blendKind('Additive_NoAlpha'), 3);
});

test('alpha layers sharing a medium are depth-sorted together, as one batch', () => {
  const r = billboard({ _tex: 'smoke', material: 'AlphaBlend', diffuse: 'smoke.dds', userData: '' });
  const packer = new FramePacker(), items = [];
  packer.billboards(layer([{ Position: [0, 0, 1] }, { Position: [0, 0, 9] }]), r, [0, 0, 0], [0, 0, 1], items);
  packer.billboards(layer([{ Position: [0, 0, 5] }]), r, [0, 0, 0], [0, 0, 1], items);
  packer.billboards(layer([{ Position: [0, 0, 7] }]), { ...r, diffuse: 'other.dds' }, [0, 0, 0], [0, 0, 1], items);
  const merged = mergeMediums(items);
  assert.equal(merged.length, 2);
  assert.deepEqual([0, 1, 2].map((k) => merged[0].instances[k * FLOATS_PER_INSTANCE + 2]), [9, 5, 1]);
});

test('alpha-blended billboards draw back to front along the view axis; additive ones keep their order', () => {
  const ls = layer([{ Position: [0, 0, 1] }, { Position: [5, 0, 9] }, { Position: [-3, 0, 5] }]);
  assert.deepEqual([...billboardOrder(ls, billboard(), 3, [0, 0, 0], [0, 0, 1])], [1, 2, 0]);
  assert.equal(billboardOrder(ls, billboard({ _kind: 1 }), 3, [0, 0, 0], [0, 0, 1]), null);
});

test('packs one instance per finite particle with its colour unclamped', () => {
  const ls = layer([
    { Position: [1, 2, 3], Size: [0.5, 0.5], Color: [2, 0.5, -1, 1.26], Rotation: [0.3] },
    { Position: [NaN, 0, 0], Size: [1, 1], Color: [1, 1, 1, 1] },
  ]);
  const items = [];
  new FramePacker().billboards(ls, billboard({ _kind: 1 }), [0, 0, 10], [0, 0, -1], items);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.count, 1);
  assert.equal(item.instances.length, FLOATS_PER_INSTANCE);
  assert.deepEqual([...item.instances.slice(0, 10)].map((x) => Math.round(x * 100) / 100), [1, 2, 3, 0.5, 0.5, 2, 0.5, -1, 1.26, 0.3]);
});

test('batches run by draw order, then far to near whatever their material', () => {
  const at = (name, drawOrder, ...z) => ({ name, drawOrder, centers: z.map((v) => [0, 0, v]) });
  const items = [at('near glow', 0, 1), at('smoke', 0, 5), at('far glow', 0, 9), at('last', 1, 20), at('two layers', 0, 30, 3)];
  assert.deepEqual(batchOrder(items, [0, 0, 0]).map((it) => it.name), ['far glow', 'smoke', 'two layers', 'near glow', 'last']);
});

test('a negative TextureID is the first picture of the atlas', () => {
  const items = [], r = billboard({ _kind: 1, _atlas: [[0, 0, 0.5, 1], [0.5, 0, 1, 1]] });
  new FramePacker().billboards(layer([{ Position: [0, 0, 0], TextureID: [-1] }]), r, [0, 0, 10], [0, 0, -1], items);
  assert.equal(items[0].instances[10], 0);
});

const ribbon = (over = {}) => ({
  kind: 'ribbon', mode: 'ViewposAligned', _kind: 1, positionField: 'Position', widthField: null, width: 1, colorField: 'Color',
  axisField: null, textureUField: null, textureIDField: 'TextureID', textureID: 0, drawOrder: 0, ...over,
});
const strip = (r, points) => {
  const ls = layer(points.map((p, i) => ({ __grp: [0], __sid: [points.length - i], ...p }))), items = [];
  new FramePacker().ribbon(ls, r, [0, 0, 10], items);
  const v = items[0].vertices;
  return Array.from({ length: items[0].count }, (_, i) => [...v.subarray(i * RIBBON_FLOATS_PER_VERT, i * RIBBON_FLOATS_PER_VERT + 5)].map((x) => Math.round(x * 1000) / 1000));
};

test('a ribbon keeps its flips when its picture is turned and follows a field', () => {
  const points = [{ Position: [0, 0, 0], U: [0.25] }, { Position: [4, 0, 0], U: [0.75] }];
  const uv = (over) => { const v = strip(ribbon({ textureUField: 'U', rotateTexture: true, ...over }), points); return [v[0], v[1], v[2]].map((x) => x.slice(3, 5)); };
  assert.deepEqual(uv({}), [[0, 0.75], [1, 0.75], [0, 0.25]]);
  assert.deepEqual(uv({ flipU: true }), [[0, 0.25], [1, 0.25], [0, 0.75]]);
  assert.deepEqual(uv({ flipV: true }), [[1, 0.75], [0, 0.75], [1, 0.25]]);
  assert.deepEqual(uv({ flipU: true, flipV: true }), [[1, 0.25], [0, 0.25], [1, 0.75]]);
});

test('pieces after the first of a ribbon with a U field take the later particle\'s picture', () => {
  const points = [0, 1, 2].map((i) => ({ Position: [i, 0, 0], U: [0], TextureID: [i] }));
  const atlas = [[0, 0, 0.25, 1], [0.25, 0, 0.5, 1], [0.5, 0, 0.75, 1]];
  const at = (over) => { const v = strip(ribbon({ _atlas: atlas, ...over }), points); return [v[0][3], v[6][3]]; };
  assert.deepEqual(at({ textureUField: 'U' }), [0, 0.5]);
  assert.deepEqual(at({}), [0, 0.25]);
});
