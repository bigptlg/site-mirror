import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/clone.js', import.meta.url), 'utf8');
const match = source.match(/const RUNTIME_BRIDGE_SOURCE = String\.raw`([\s\S]*?)`;\n\nfunction cleanSegment/);
if (!match) throw new Error('Não foi possível localizar o runtime bridge.');
new vm.Script(match[1], { filename: 'site-mirror-runtime.js' });
console.log('Runtime bridge: sintaxe válida.');
