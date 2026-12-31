// Mission Control in one command: the web app in Docker and one orchestrator per checkout on this machine.
//   node scripts/stack.mjs up | down | logs      (npm run up, npm run down, npm run logs)
// The checkouts come from MC_CHECKOUTS in .env; without it only the web app starts.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

const ROOT = resolve(import.meta.dirname, '..');
const RUN = join(ROOT, '.run');
const ENTRY = join(ROOT, 'orchestrator', 'index.ts');
const START_SECONDS = 60;

const envFile = join(ROOT, '.env');
const fromFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
const setting = (name) => (process.env[name] ?? fromFile[name] ?? '').trim();
const fail = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- the web app ---------- */
/** `docker compose`, or the standalone docker-compose binary (Homebrew's Docker CLI doesn't always find the plugin). */
function composeCommand() {
  for (const cmd of [['docker', 'compose'], ['docker-compose']]) {
    if (spawnSync(cmd[0], [...cmd.slice(1), 'version'], { stdio: 'ignore' }).status === 0) return cmd;
  }
  return fail('Docker Compose is not installed.');
}
const compose = (...args) => {
  const [bin, ...pre] = composeCommand();
  return spawnSync(bin, [...pre, ...args], { cwd: ROOT, stdio: 'inherit' }).status ?? 1;
};
function requireDocker() {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) fail('Docker is not running. Start it (Docker Desktop, OrbStack or `colima start`) and try again.');
}

/* ---------- the orchestrators ---------- */
/** MC_CHECKOUTS: comma separated paths, each optionally `repo=path` when the origin remote doesn't name the repository. */
function checkouts() {
  const seen = new Set();
  return setting('MC_CHECKOUTS').split(',').map((s) => s.trim()).filter(Boolean).map((entry) => {
    const [, repo, path] = /^(?:([^=]+)=)?(.+)$/.exec(entry);
    const dir = resolve(ROOT, path.trim().replace(/^~(?=\/|$)/, homedir()));
    if (!existsSync(join(dir, '.git'))) fail(`MC_CHECKOUTS: ${dir} is not a git checkout.`);
    const name = (repo?.trim() || basename(dir)).replace(/[^\w.-]+/g, '__');
    if (seen.has(name)) fail(`MC_CHECKOUTS: two entries are called ${name}. Write one as owner/name=path.`);
    seen.add(name);
    return { name, repo: repo?.trim(), dir };
  });
}
const pidFile = (name) => join(RUN, `${name}.pid`);
const logFile = (name) => join(RUN, `${name}.log`);
const started = () => (existsSync(RUN) ? readdirSync(RUN).filter((f) => f.endsWith('.pid')).map((f) => f.slice(0, -4)) : []);

/** The pid from a pid file, only while it is still an orchestrator of this folder: pids are reused after a reboot. */
function runningPid(name) {
  try {
    const pid = Number(readFileSync(pidFile(name), 'utf8'));
    if (!pid) return null;
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes(ENTRY) ? pid : null;
  } catch { return null; }
}

/** Stops the orchestrator only. Agents run in their own process groups, carry on, and are picked up on the next start. */
async function stopOrchestrator(name) {
  const pid = runningPid(name);
  if (pid) {
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 20 && runningPid(name); i++) await sleep(250);
    if (runningPid(name)) process.kill(pid, 'SIGKILL');
    console.log(`✓ Orchestrator ${name} stopped`);
  }
  rmSync(pidFile(name), { force: true });
}

async function startOrchestrator({ name, repo, dir }) {
  mkdirSync(RUN, { recursive: true });
  const log = logFile(name);
  const fd = openSync(log, 'w');
  // Plain node with the tsx loader (not the tsx CLI, which adds a parent process), so the pid is the orchestrator's own.
  const child = spawn(process.execPath, ['--import', 'tsx', ENTRY, '--checkout', dir, ...(repo ? ['--repo', repo] : [])], { cwd: ROOT, detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.on('error', () => { exited = true; });
  child.unref();
  if (child.pid) writeFileSync(pidFile(name), String(child.pid));
  // It prints this line once its sign-ins and labels are fine; before that it exits with the reason.
  for (let i = 0; i < START_SECONDS * 4; i++) {
    if (exited) {
      rmSync(pidFile(name), { force: true });
      console.error(`✗ Orchestrator ${name} did not start:\n${readFileSync(log, 'utf8').trim()}`);
      return false;
    }
    if (readFileSync(log, 'utf8').includes('Mission Control orchestrator for')) {
      console.log(`✓ Orchestrator ${name} is running (pid ${child.pid}), log: ${log}`);
      return true;
    }
    await sleep(250);
  }
  console.warn(`! Orchestrator ${name} is still starting after ${START_SECONDS}s. See ${log}`);
  return true;
}

/* ---------- commands ---------- */
async function up() {
  const wanted = checkouts();
  requireDocker();
  if (!existsSync(envFile)) console.warn('! No .env yet: copy .env.example to .env and set GITHUB_TOKEN and MC_REPOS.');
  if (/(^|,)\s*gitlab:/.test(setting('MC_REPOS')) && !setting('GITLAB_TOKEN')) console.warn("! Set GITLAB_TOKEN in .env: the container can't use this machine's glab sign-in.");

  if (compose('up', '-d', '--build', '--wait') !== 0) fail('The web app did not start. See the output above, or `npm run logs`.');
  console.log(`✓ Mission Control: http://localhost:${setting('PORT') || 8787}`);

  if (wanted.length && !existsSync(join(ROOT, 'node_modules', 'tsx'))) {
    console.log('Installing packages for the orchestrator…');
    if (spawnSync('npm', ['ci'], { cwd: ROOT, stdio: 'inherit' }).status !== 0) fail('npm ci failed.');
  }
  // Check this before stopping anything: a terminal without Claude Code on its PATH would leave no orchestrator running.
  if (wanted.length && spawnSync('claude', ['--version'], { stdio: 'ignore' }).status !== 0) {
    fail('Claude Code is not on PATH in this terminal, so the orchestrators were left as they were. Install it, or add its folder (usually ~/.local/bin) to PATH, and run this again.');
  }
  // Restart what runs, so it picks up new code, and stop checkouts that were taken out of MC_CHECKOUTS.
  for (const name of started()) await stopOrchestrator(name);
  if (!wanted.length) console.log('  Web app only. Set MC_CHECKOUTS in .env to run agents too.');
  let ok = true;
  for (const c of wanted) ok = (await startOrchestrator(c)) && ok;
  process.exit(ok ? 0 : 1);
}

async function down() {
  for (const name of started()) await stopOrchestrator(name);
  requireDocker();
  process.exit(compose('down'));
}

function logs() {
  const files = started().map(logFile).filter((f) => existsSync(f));
  const [bin, ...pre] = composeCommand();
  const children = [spawn(bin, [...pre, 'logs', '-f', '--tail', '50'], { cwd: ROOT, stdio: 'inherit' })];
  if (files.length) children.push(spawn('tail', ['-n', '50', '-F', ...files], { stdio: 'inherit' }));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { children.forEach((c) => c.kill('SIGTERM')); process.exit(0); });
}

const commands = { up, down, logs };
const command = commands[process.argv[2]];
if (!command) fail('Usage: node scripts/stack.mjs up | down | logs');
await command();
