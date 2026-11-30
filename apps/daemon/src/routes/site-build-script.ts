/**
 * Runs inside an isolated daemon build runtime, never in the credentialed uploader.
 * No imports from the application: the script must work in an existing sandbox.
 * stdout is the ZIP itself; child-process output is deliberately captured.
 */
export const SITE_BUILD_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { deflateRawSync } = require('node:zlib');

async function main() {
  const project = fs.realpathSync(process.argv[process.argv[1] === '-' ? 2 : 1]);
  const temp = process.argv[2] ? fs.realpathSync(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'buda-site-build-'));
  const maximumBytes = 64 * 1024 * 1024;
  const maximumArchiveBytes = 32 * 1024 * 1024;
  const env = {
    PATH: path.join(project, 'node_modules/.bin') + ':' + (process.env.PATH || '/usr/local/bin:/usr/bin:/bin'),
    HOME: path.join(temp, 'home'),
    XDG_CONFIG_HOME: path.join(temp, 'home'),
    CI: 'true', WRANGLER_SEND_METRICS: 'false',
    NODE_ENV: 'production',
  };
  fs.mkdirSync(env.HOME);
  function inside(file, allowMissing = false) {
    // Wrangler custom builds may create main/assets. Validate the nearest
    // existing parent now and re-check the produced assets after the build.
    if (allowMissing && !fs.existsSync(file)) {
      const parent = inside(path.dirname(file), true);
      return path.join(parent, path.basename(file));
    }
    const real = fs.realpathSync(file);
    if (real !== project && !real.startsWith(project + path.sep)) throw Error('outside-project');
    return real;
  }
  function run(command, args, cwd = project) {
    const result = spawnSync(command, args, { cwd, env, timeout: 240000, maxBuffer: 2 * 1024 * 1024 });
    if (result.status !== 0 || result.error) throw Error('build-failed');
  }
  function jsonc(raw) {
    let out = '', quoted = false, escaped = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i], next = raw[i + 1];
      if (quoted) {
        out += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') { quoted = true; out += ch; }
      else if (ch === '/' && next === '/') {
        while (i < raw.length && raw[i] !== '\n') i++;
        out += '\n';
      } else if (ch === '/' && next === '*') {
        i += 2;
        while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
        i++;
        out += ' ';
      } else if (ch === ',') {
        let j = i + 1;
        while (/\s/.test(raw[j] || '') && j < raw.length) j++;
        if (raw[j] !== '}' && raw[j] !== ']') out += ch;
      } else out += ch;
    }
    return JSON.parse(out);
  }
  try {
    const app = JSON.parse(fs.readFileSync(inside(path.join(project, 'buda.app.json')), 'utf8'));
    const deploy = app.deploy || {};
    let configPath;
    const pointerPath = path.join(project, '.wrangler/deploy/config.json');
    if (fs.existsSync(pointerPath)) {
      const pointer = JSON.parse(fs.readFileSync(inside(pointerPath), 'utf8'));
      if (typeof pointer.configPath !== 'string') throw Error('invalid-config-pointer');
      configPath = inside(path.resolve(path.dirname(pointerPath), pointer.configPath));
    } else {
      for (const name of ['wrangler.json', 'wrangler.jsonc']) {
        const candidate = path.join(project, name);
        if (fs.existsSync(candidate)) { configPath = inside(candidate); break; }
      }
    }
    const config = configPath ? jsonc(fs.readFileSync(configPath, 'utf8')) : {};
    const configDir = configPath ? path.dirname(configPath) : project;
    // A dry run cannot authorize account resources. Reject rather than drop a
    // required binding and accidentally deploy an app that can never work.
    const allowed = new Set([
      '$schema', 'name', 'main', 'compatibility_date', 'compatibility_flags',
      'assets', 'build', 'vars', 'rules', 'no_bundle', 'find_additional_modules',
      'base_dir', 'tsconfig', 'alias', 'minify', 'upload_source_maps',
      'account_id', 'workers_dev', 'preview_urls', 'routes', 'route',
      'observability', 'send_metrics',
    ]);
    for (const key of Object.keys(config)) {
      if (!allowed.has(key)) throw Error('unsupported-worker-configuration');
    }
    // Dry-run output does not expose Wrangler's effective module-rule MIME
    // metadata. Never guess Text/Data semantics for caller-defined rules.
    if (config.rules && (!Array.isArray(config.rules) || config.rules.length > 0)) {
      throw Error('unsupported-worker-module-rules');
    }
    if (config.assets && Object.keys(config.assets).some(key =>
      !['directory', 'binding', 'not_found_handling', 'run_worker_first', 'html_handling'].includes(key))) {
      throw Error('unsupported-assets-configuration');
    }
    if (config.assets?.binding && config.assets.binding !== 'ASSETS') throw Error('unsupported-assets-binding');
    if (config.assets?.html_handling && config.assets.html_handling !== 'auto-trailing-slash') {
      throw Error('unsupported-assets-configuration');
    }
    if (config.assets?.run_worker_first !== undefined && typeof config.assets.run_worker_first !== 'boolean') {
      throw Error('unsupported-assets-configuration');
    }
    let entry = deploy.entry ? inside(path.resolve(project, deploy.entry), !!config.build?.command) :
      config.main ? inside(path.resolve(configDir, config.main), !!config.build?.command) : null;
    if (!entry && !configPath && app.framework !== 'static') {
      for (const name of ['.open-next/worker.js', '.output/worker.js', 'dist/worker.js']) {
        const candidate = path.join(project, name);
        if (fs.existsSync(candidate)) { entry = inside(candidate); break; }
      }
    }
    let assetsDir = deploy.assets ? inside(path.resolve(project, deploy.assets), !!config.build?.command) :
      config.assets?.directory ? inside(path.resolve(configDir, config.assets.directory), !!config.build?.command) : null;
    if (!assetsDir) {
      for (const name of app.framework === 'static' ? ['public'] : ['dist/client', '.open-next/assets', ...(!entry ? ['dist'] : []), 'public']) {
        const candidate = path.join(project, name);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          assetsDir = inside(candidate); break;
        }
      }
    }
    if (!entry && !assetsDir) throw Error('missing-built-output');
    if (!entry && app.framework !== 'static' && !fs.existsSync(path.join(assetsDir, 'index.html'))) {
      throw Error('missing-worker-output');
    }
    if (!entry) {
      entry = path.join(temp, 'index.mjs');
      fs.writeFileSync(entry, 'export default { fetch(request, env) { return env.ASSETS.fetch(request); } };');
    }
    const compatibilityDate = deploy.compatibilityDate || config.compatibility_date || '2026-06-04';
    const outdir = path.join(temp, 'modules');
    const dryConfig = {
      name: 'buda-build-only', main: entry, compatibility_date: compatibilityDate,
      compatibility_flags: config.compatibility_flags || [],
      ...(assetsDir ? { assets: { directory: assetsDir, binding: 'ASSETS' } } : {}),
      ...(config.build ? { build: { ...config.build, cwd: inside(path.resolve(configDir, config.build.cwd || '.')) } } : {}),
      ...(config.no_bundle ? { no_bundle: true } : {}),
      ...(config.find_additional_modules ? { find_additional_modules: true } : {}),
      ...(config.base_dir ? { base_dir: inside(path.resolve(configDir, config.base_dir)) } : {}),
      ...(config.tsconfig ? { tsconfig: inside(path.resolve(configDir, config.tsconfig)) } : {}),
      ...(config.alias ? { alias: config.alias } : {}),
    };
    const dryConfigPath = path.join(temp, 'wrangler.json');
    fs.writeFileSync(dryConfigPath, JSON.stringify(dryConfig));
    run('wrangler', ['deploy', '--dry-run', '--outdir', outdir, '--metafile', '--config', dryConfigPath]);
    const files = [];
    let total = 0;
    function add(name, file) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw Error('unsupported-file');
      if (stat.size > 25 * 1024 * 1024 || total + stat.size > maximumBytes || files.length >= 10000) throw Error('artifact-too-large');
      const content = fs.readFileSync(file);
      total += content.length;
      if (content.length !== stat.size || total > maximumBytes) throw Error('artifact-too-large');
      files.push({ name, content });
    }
    function walk(dir, prefix, visit) {
      for (const name of fs.readdirSync(dir).sort()) {
        const file = path.join(dir, name), stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) throw Error('unsupported-file');
        if (stat.isDirectory()) walk(file, prefix + name + '/', visit);
        else visit(prefix + name, file);
      }
    }
    const modules = [];
    walk(outdir, '', (name, file) => {
      if (name === 'README.md' || name.endsWith('.map') || name === 'bundle-meta.json') return;
      const extension = path.extname(name).toLowerCase();
      const type = ['.js', '.mjs'].includes(extension) ? 'application/javascript+module' :
        extension === '.cjs' ? 'application/javascript' : extension === '.wasm' ? 'application/wasm' :
        ['.txt', '.html', '.sql'].includes(extension) ? 'text/plain' : 'application/octet-stream';
      modules.push({ name, contentType: type });
      add('modules/' + name, file);
    });
    // Wrangler normalizes .mjs/.ts entries to .js. The metafile identifies the
    // emitted entry; its filename is not necessarily the source basename.
    let mainModule;
    const metafilePath = path.join(outdir, 'bundle-meta.json');
    if (fs.existsSync(metafilePath)) {
      const metafile = JSON.parse(fs.readFileSync(metafilePath, 'utf8'));
      for (const [output, metadata] of Object.entries(metafile.outputs || {})) {
        if (metadata.entryPoint && path.resolve(project, metadata.entryPoint) === entry) {
          mainModule = path.basename(output); break;
        }
      }
    }
    if (!mainModule) {
      const sourceName = path.basename(entry);
      const emittedName = sourceName.replace(/\.(mjs|cjs|ts|mts|cts|tsx|jsx)$/i, '.js');
      mainModule = modules.some(module => module.name === emittedName) ? emittedName : sourceName;
    }
    if (!modules.some(module => module.name === mainModule)) throw Error('missing-worker-output');
    if (assetsDir) walk(inside(assetsDir), '', (name, file) => add('assets/' + name, file));
    const manifest = {
      version: 1, framework: app.framework === 'static' ? 'static' : fs.existsSync(path.join(project, '.open-next')) ? 'nextjs' : 'vite',
      mainModule, modules, compatibilityDate,
      compatibilityFlags: config.compatibility_flags || [],
      notFoundHandling: deploy.notFoundHandling || config.assets?.not_found_handling || 'single-page-application',
      runWorkerFirst: config.assets?.run_worker_first === true,
      vars: config.vars || {},
    };
    files.unshift({ name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest)) });
    // A small conventional ZIP writer avoids depending on project packages.
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
      return n >>> 0;
    });
    const local = [], central = [];
    let offset = 0;
    for (const file of files) {
      const name = Buffer.from(file.name), data = deflateRawSync(file.content);
      let crc = 0xffffffff;
      for (const byte of file.content) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
      crc = (crc ^ 0xffffffff) >>> 0;
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
      header.writeUInt16LE(0x800, 6); header.writeUInt16LE(8, 8);
      header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18);
      header.writeUInt32LE(file.content.length, 22); header.writeUInt16LE(name.length, 26);
      const index = Buffer.alloc(46);
      index.writeUInt32LE(0x02014b50); index.writeUInt16LE(20, 4); index.writeUInt16LE(20, 6);
      index.writeUInt16LE(0x800, 8); index.writeUInt16LE(8, 10);
      index.writeUInt32LE(crc, 16); index.writeUInt32LE(data.length, 20);
      index.writeUInt32LE(file.content.length, 24); index.writeUInt16LE(name.length, 28);
      index.writeUInt32LE(offset, 42);
      local.push(header, name, data); central.push(index, name);
      offset += header.length + name.length + data.length;
      if (offset > maximumArchiveBytes) throw Error('artifact-too-large');
    }
    const directory = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    const zip = Buffer.concat([...local, directory, end]);
    if (zip.length > maximumArchiveBytes) throw Error('artifact-too-large');
    process.stdout.write(zip);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
main().catch(() => { process.stderr.write('Safe site build failed. Check built output, supported Wrangler configuration and local Wrangler installation.'); process.exitCode = 1; });
`;
