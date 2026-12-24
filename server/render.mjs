// render.mjs — one bake render: stdin {engine, params} (flat
// params+settings, the synth-gen shape) -> stdout json
// {wav_base64, name, baseNote, loopMode, loopStart, loopEnd,
// sampleRate}. runs the vendored frontend engines (server/vendor/)
// so an api bake sounds like a synth-lab bake. 44100hz always.
import { generateSampleFromEngine } from './vendor/synth-gen.js';

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
try {
  const { engine, params } = JSON.parse(raw);
  const r = generateSampleFromEngine(engine, params || {}, 44100);
  process.stdout.write(JSON.stringify({
    wav_base64: Buffer.from(r.wavBytes).toString('base64'),
    name: r.name, baseNote: r.baseNote,
    loopMode: r.loopMode, loopStart: r.loopStart, loopEnd: r.loopEnd,
    sampleRate: r.sampleRate,
  }));
} catch (e) {
  process.stderr.write(String((e && e.message) || e) + '\n');
  process.exit(1);
}
