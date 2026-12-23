// 由 rokbot-mcp-site 服务端统一管理。把发布需要的文件收拢到 _artifact/：
//   wrangler.json、worker/（wrangler --dry-run 打包结果）、assets/（静态资源目录）、migrations/<binding>/、manifest.json
import fs from 'node:fs';
import path from 'node:path';

const strip = (t) => t.replace(/\/\*[\s\S]*?\*\/|(^|[^:"'])\/\/.*$/gm, '$1').replace(/,(\s*[}\]])/g, '$1');
const file = fs.existsSync('wrangler.json') ? 'wrangler.json' : 'wrangler.jsonc';
const cfg = JSON.parse(strip(fs.readFileSync(file, 'utf8')));
const out = '_artifact';
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(file, path.join(out, 'wrangler.json'));

const inside = (p) => {
  const r = path.resolve(p);
  if (r !== process.cwd() && !r.startsWith(process.cwd() + path.sep)) throw new Error(`路径不在项目内：${p}`);
  return r;
};
const manifest = { main: null, assets: null, migrations: {} };

if (cfg.main) {
  const dir = '.deploy/worker';
  const files = fs.readdirSync(dir).filter((f) => /\.(m?js|wasm|map|txt|html|bin)$/.test(f) || fs.statSync(path.join(dir, f)).isDirectory());
  const want = path.basename(cfg.main).replace(/\.(ts|mts|tsx|jsx|js|mjs)$/, '.js');
  const entry = files.includes(want) ? want : files.find((f) => /\.m?js$/.test(f));
  if (!entry) throw new Error('wrangler --dry-run 没有生成 Worker 文件');
  fs.cpSync(dir, path.join(out, 'worker'), { recursive: true });
  manifest.main = entry;
}
if (cfg.assets?.directory) {
  const src = inside(cfg.assets.directory);
  if (!fs.existsSync(src)) throw new Error(`静态资源目录不存在：${cfg.assets.directory}（编译是否成功？）`);
  fs.cpSync(src, path.join(out, 'assets'), { recursive: true });
  manifest.assets = 'assets';
}
for (const d of cfg.d1_databases ?? []) {
  const src = inside(d.migrations_dir ?? 'migrations');
  if (fs.existsSync(src)) {
    fs.cpSync(src, path.join(out, 'migrations', d.binding), { recursive: true });
    manifest.migrations[d.binding] = `migrations/${d.binding}`;
  }
}
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('artifact:', JSON.stringify(manifest));
