import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePkfx } from '../src/engine/parser.js';
import { buildEffect } from '../src/engine/model.js';
import { System } from '../src/engine/sim.js';
import { FramePacker } from '../src/render/packer.js';
import { seededRandom } from './helpers.js';

const DT = 1 / 60;
const near = (a, b, e = 1e-4) => assert.ok(Math.abs(a - b) < e, `${a} is not ${b}`);
const obj = (cls, id, body = '') => `${cls}\t$LOCAL$/${id}\n{\n${body}\n}\n`;
const ref = (id) => `"$LOCAL$/${id}"`;
const list = (ids) => `{ ${ids.map((id) => `${ref(id)},`).join(' ')} }`;
const spawner = (id, layer, body = '') => obj('CActionFactoryParticleSpawnerBase', id, `Descriptor = ${ref(layer)};\n${body}`);
const layer = (id, { spawn = '', fields = {}, evolvers = [], events = {}, renderer = null } = {}) => [
  obj('CParticleDescriptor', id, [
    renderer ? `Renderer = ${ref(renderer)};` : '',
    `SpawnEvaluator = ${ref(`${id}_spawn`)};`, `States = ${list([`${id}_state`])};`,
    `CustomFields = ${list(Object.keys(fields).map((f) => `${id}_${f}`))};`,
    `CustomEvents = ${list(Object.keys(events).map((e) => `${id}_${e}`))};`,
  ].join('\n')),
  obj('CCompilerSyntaxNodeExpression', `${id}_spawn`, `Expression = "function void Eval() { ${spawn} }";`),
  obj('CParticleState', `${id}_state`, `Evolvers = ${list(evolvers)};`),
  ...Object.entries(fields).map(([f, type]) => obj('CParticleFieldDeclaration', `${id}_${f}`, `FieldName = "${f}";\nFieldType = ${type};`)),
  ...Object.entries(events).map(([e, action]) => obj('CParticleEventDeclaration', `${id}_${e}`, `EventName = "${e}";\nEventAction = ${ref(action)};`)),
].join('');
const script = (id, code, body = '') => obj('CParticleEvolver_Script', id, `Expression = ${ref(`${id}_code`)};\n${body}`)
  + obj('CCompilerSyntaxNodeExpression', `${id}_code`, `Expression = "function void Eval() { ${code} }";`);

function start(root, ...objects) {
  const warnings = [], rng = seededRandom(3);
  const text = `Version = 1.13.4.53415;\n${obj('CParticleEffect', 'Resource', `OnSpawn = ${ref(root)};`)}${objects.join('')}`;
  const system = new System(buildEffect(parsePkfx(text), rng, { warn: (m) => warnings.push(m) }), rng);
  return { system, warnings, step: (n = 1) => { for (let k = 0; k < n; k++) system.update(DT); } };
}
const ages = (l) => Array.from({ length: l.count }, (_, i) => l.getAt(i, 'Age')[0]);

test('a burst appears with age 0 in the first frame, a stream with the second', () => {
  const { system, step } = start('Both',
    obj('CActionFactoryWithChilds', 'Both', `ChildList = ${list(['Burst', 'Stream'])};`),
    spawner('Burst', 'A', 'SpawnCount = 2;'), spawner('Stream', 'B', 'SpawnCount = 60;\nInfinite = true;'), layer('A'), layer('B'));
  step();
  assert.deepEqual(ages(system.layers[0]), [0, 0]);
  assert.equal(system.layers[1].count, 0);
  step();
  near(ages(system.layers[0])[0], DT);
  assert.ok(system.layers[1].count > 0);
});

test('a delayed action starts with the first whole frame after it is due', () => {
  // the folder starts in frame 1, so what is due 0.045 s later waits for frame 5
  const { system, step } = start('All',
    obj('CActionFactoryWithChilds', 'All', `ChildList = ${list(['Own', 'Folder'])};`),
    spawner('Own', 'A', 'SpawnCount = 1;\nDelay = 0.045;'),
    obj('CActionFactoryWithChilds', 'Folder', `Delay = 0.045;\nChildList = ${list(['Inner'])};`), spawner('Inner', 'B', 'SpawnCount = 1;'),
    layer('A'), layer('B'));
  step(4);
  assert.deepEqual(system.layers.map((l) => l.count), [0, 0]);
  step();
  near(ages(system.layers[0])[0], DT);                 // its own delay: that whole frame
  assert.deepEqual(ages(system.layers[1]), [0]);       // the folder's: started anew
});

test('a particle dies in the frame its LifeRatio reaches 1', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'), layer('A', { spawn: 'Life = 0.15;' }));
  step(9);
  assert.equal(system.layers[0].count, 1);
  step();
  assert.equal(system.layers[0].count, 0);
});

test('OnDeath sees where life really ended, and its children face along the velocity', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'),
    layer('A', { spawn: 'Life = 0.025; Velocity = float3(4, 0, 0);', evolvers: ['Move'], events: { OnDeath: 'Child' } }),
    obj('CParticleEvolver_Physics', 'Move'), spawner('Child', 'B', 'SpawnCount = 1;'),
    layer('B', { spawn: 'Velocity = float3(0, 1, 2);', evolvers: ['Move'] }));
  step(3);
  const b = system.layers[1];
  near(b.getAt(0, 'Position')[0], 0.1);                // 4 * 0.025, not the frame's end
  [2, 1, 0].forEach((x, k) => near(b.getAt(0, 'Velocity')[k], x));
});

test('an evolver with an UpdateRate skips frames, not new particles', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'),
    layer('A', { spawn: 'Life = 9;', fields: { N: 'float' }, evolvers: ['Count'] }), script('Count', 'N += 1;', 'UpdateRate = Rate_Quarter;'));
  step(10);
  assert.equal(system.layers[0].getAt(0, 'N')[0], 1 + 3);   // born, then frames 0, 4 and 8 of the layer
});

test('scripts see Size as wide as it is declared', () => {
  const spawn = 'Size = 0.5; Out = float3(2 * Size, 3 * Size, 4 * Size);';
  const one = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'), layer('A', { spawn, fields: { Size: 'float', Out: 'float3' } }));
  one.step();
  assert.deepEqual(one.system.layers[0].getAt(0, 'Out'), [1, 1.5, 2]);
  const three = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'), layer('A', { spawn: 'Size = float3(1, 2, 3);', fields: { Size: 'float3' } }));
  three.step();
  assert.deepEqual(three.system.layers[0].getAt(0, 'Size'), [1, 2, 3]);
});

test('an attribute default is held inside its declared limits', () => {
  const rng = seededRandom(1);
  const effect = buildEffect(parsePkfx([
    'Version = 1.13.4.53415;', obj('CParticleEffect', 'Resource', `CustomAttributes = ${ref('L')};`), obj('CParticleAttributeList', 'L', `AttributeList = ${list(['Hue', 'Free'])};`),
    obj('CParticleAttributeDeclaration', 'Hue', 'AttributeName = "Hue";\nHasMin = true;\nMinValueF4 = float4(1, 0, 0, 0);'),
    obj('CParticleAttributeDeclaration', 'Free', 'AttributeName = "Free";\nMinValueF4 = float4(1, 0, 0, 0);'),
  ].join('\n')), rng);
  assert.deepEqual([effect.attributes.Hue[0], effect.attributes.Free[0]], [1, 0]);
});

test('MeshId picks the mesh of each particle, and an offset field moves it', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 5;'),
    layer('A', { spawn: 'MeshId = spawner.EmittedCount - 1; Off = float3(0, 2, 0);', fields: { Off: 'float3' }, renderer: 'Draw' }),
    obj('CParticleRenderer_Mesh', 'Draw', `Meshes = ${list(['M0', 'M1'])};\nPositionOffsetField = "Off";`),
    obj('CParticleRenderer_Mesh_Descriptor', 'M0', 'Mesh = "Meshes/a.pkmm";'), obj('CParticleRenderer_Mesh_Descriptor', 'M1', 'Mesh = "Meshes/b.pkmm";'));
  step();
  const [l] = system.layers, packer = new FramePacker(), items = [];
  assert.deepEqual(l.L.renderers.map((r) => r.mesh), ['Meshes/a.pkmm', 'Meshes/b.pkmm']);
  for (const r of l.L.renderers) packer.mesh(l, r, items);
  assert.deepEqual(items.map((d) => d.count), [2, 3]);   // ids -1 and 0, then 1, 2 and 3
  assert.equal(items[0].instances[10], 2);
});

test('a spawn script reads the time its particle was born', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 60;\nInfinite = true;'),
    layer('A', { spawn: 'Life = 9; T = scene.Time;', fields: { T: 'float' } }));
  step(5);
  const l = system.layers[0];
  assert.ok(l.count > 3);
  for (let i = 0; i < l.count; i++) near(l.getAt(i, 'T')[0], 5 * DT - ages(l)[i]);
});

test('a Rotation declared as float3 keeps its three angles', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'), layer('A', { spawn: 'Rotation = float3(1, 2, 3);', fields: { Rotation: 'float3' } }));
  step();
  assert.deepEqual(system.layers[0].getAt(0, 'Rotation'), [1, 2, 3]);
});

test('a stream for a total count emits all of it', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 15;\nSpawnCountMode = TotalParticleCount;\nDurationInSeconds = 0.15;\nFirstSpawnDelay = 1;'), layer('A', { spawn: 'Life = 9;' }));
  step(30);
  assert.equal(system.layers[0].count, 15);
});

test('Localspace takes the alpha of a Color that turns', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'), layer('A', { spawn: 'Color = float4(1, 1, 1, 1);', evolvers: ['Local'] }),
    obj('CParticleEvolver_Localspace', 'Local'));
  step(2);
  assert.equal(system.layers[0].getAt(0, 'Color')[3], 1);
  const text = layer('A', { spawn: 'Color = float4(1, 1, 1, 1);', fields: { Color: 'float4' }, evolvers: ['Local'] }).replace('FieldType = float4;', 'FieldType = float4;\nTransformFilter = rotate;');
  const turning = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'), text, obj('CParticleEvolver_Localspace', 'Local'));
  turning.step(3);
  assert.deepEqual(turning.system.layers[0].getAt(0, 'Color'), [1, 1, 1, 0]);
});

test('a stream spreads over the emitter\'s way, unless a Localspace carries it', () => {
  const both = (evolvers) => {
    const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 240;\nInfinite = true;'), layer('A', { spawn: 'Life = 9;', evolvers }), obj('CParticleEvolver_Localspace', 'Local'));
    step();
    system.emitter[0] = 1; step();
    return Array.from({ length: system.layers[0].count }, (_, i) => system.layers[0].getAt(i, 'Position')[0]);
  };
  const free = both([]), carried = both(['Local']);
  assert.ok(new Set(free).size > 2 && Math.min(...free) < 0.5);
  assert.ok(carried.length > 2 && carried.every((x) => x === 1));
});

test('a root particle inherits no speed from a moving emitter', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 60;\nInfinite = true;'),
    layer('A', { spawn: 'Life = 9;' }).replace('SpawnEvaluator', 'InheritInitialVelocity = 1;\nSpawnEvaluator'));
  step(); system.emitter[0] = 1; step(2);
  assert.ok(system.layers[0].count);
  assert.deepEqual(system.layers[0].getAt(0, 'Velocity'), [0, 0, 0]);
});

test('Localspace without the effect\'s transforms works where the event happened', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'),
    layer('A', { spawn: 'Life = 0.025; Position = float3(5, 6, 7); Velocity = float3(1, 0, 0);', fields: { Velocity: 'float3' }, events: { OnDeath: 'Child' } }),
    spawner('Child', 'B', 'SpawnCount = 1;'), layer('B', { spawn: 'Life = 9;', evolvers: ['Local'] }),
    obj('CParticleEvolver_Localspace', 'Local', `UseEffectTransforms = false;\nChildList = ${list(['Put'])};`), script('Put', 'Position = float3(0, 2, 3);'));
  step(6);
  // local Z is the parent's direction, +X
  system.layers[1].getAt(0, 'Position').forEach((x, k) => near(x, [8, 8, 7][k]));
});

test('a last partial step is not carried once more', () => {
  const { system, step } = start('Go', spawner('Go', 'A', 'SpawnCount = 1;'),
    layer('A', { spawn: 'Life = 0.04;', evolvers: ['Local'], events: { OnDeath: 'Child' } }), obj('CParticleEvolver_Localspace', 'Local'),
    spawner('Child', 'B', 'SpawnCount = 1;'), layer('B', { spawn: 'Life = 9;' }));
  for (let k = 0; k < 6; k++) { system.emitter[0] = k; step(); }
  // carried in the second and third frame, dead in the fourth
  assert.equal(system.layers[1].getAt(0, 'Position')[0], 2);
});

test('a quad without the axis its mode needs faces the screen', () => {
  const mode = (body) => start('S', spawner('S', 'A'), layer('A', { renderer: 'R' }), obj('CParticleRenderer_Billboard', 'R', body)).system.layers[0].L.renderers[0].mode;
  assert.equal(mode('BillboardMode = PlanarAlignedQuad;\nAxis2Field = "Up";'), 4);
  assert.equal(mode('BillboardMode = PlanarAlignedQuad;'), 0);
  assert.equal(mode('BillboardMode = VelocityAxisAligned;'), 2);
  assert.equal(mode('BillboardMode = VelocityAxisAligned;\nAxisField = "";'), 0);
});

test('distortion draws nothing', () => {
  for (const cls of ['CParticleRenderer_Billboard', 'CParticleRenderer_Ribbon']) {
    const { system } = start('S', spawner('S', 'A'), layer('A', { renderer: 'R' }), obj(cls, 'R', 'BillboardingMaterial = AlphaBlend_Distortion;'));
    assert.deepEqual(system.layers[0].L.renderers, []);
  }
});
